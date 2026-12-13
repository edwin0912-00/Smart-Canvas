"""Tests for server/scripts.py. pytest is not needed: python3 test/test_scripts.py"""
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "server"))
import scripts as sc  # noqa: E402

SEVEN = """ЕКСТ. ВУЛИЦЯ - НІЧ

СЦЕНА 1. Машина під дощем.

Дощ б'є по лобовому склу.  \r
Детектив сидить у темряві.



ДЕТЕКТИВ
Хто там?

Стук у вікно.

Незнайомець: Відчиніть."""


class Parse(unittest.TestCase):
    def test_round_trip(self):
        st = sc.parse(SEVEN, "Дощ")
        self.assertEqual(sc.export(st), sc.normalize(SEVEN))
        self.assertEqual(sc.export(sc.parse(sc.export(st))), sc.export(st))

    def test_kinds(self):
        st = sc.parse(SEVEN)
        got = [(b["kind"], b["speaker"]) for b in st["blocks"]]
        self.assertEqual(got, [("scene", ""), ("scene", ""), ("action", ""), ("dialogue", "ДЕТЕКТИВ"),
                               ("action", ""), ("dialogue", "Незнайомець")])
        self.assertEqual(sc.kind_of("INT. CAR - NIGHT")[0], "scene")
        self.assertEqual(sc.kind_of("12. Ранок")[0], "scene")
        self.assertEqual(sc.kind_of("НІЧ")[0], "action")   # caps line alone is not a cue

    def test_ids_and_limits(self):
        st = sc.parse(SEVEN)
        self.assertEqual([b["id"] for b in st["blocks"]], ["b1", "b2", "b3", "b4", "b5", "b6"])
        self.assertEqual(st["next"], 7)
        self.assertEqual(st["title"], "Без назви")
        for bad, code in (("   \n\n ", "bad_op"), ("x" * (sc.MAX_BLOCK + 1), "too_big"),
                          ("\n\n".join(["a"] * (sc.MAX_BLOCKS + 1)), "too_big")):
            with self.assertRaises(sc.OpError) as e:
                sc.parse(bad)
            self.assertEqual(e.exception.code, code)

    def test_hash_is_stable(self):
        a, b = sc.parse(SEVEN, "Дощ"), sc.parse(SEVEN, "Дощ")
        self.assertEqual(sc.state_hash(a), sc.state_hash(b))
        self.assertRegex(sc.state_hash(a), r"^[0-9a-f]{64}$")
        self.assertEqual(len(sc.view(a)["blocks"][0]["hash"]), 12)
        self.assertNotIn("hash", a["blocks"][0])


class Ops(unittest.TestCase):
    def setUp(self):
        self.st = sc.parse(SEVEN)

    def op(self, **op):
        return sc.apply_op(self.st, op)

    def refused(self, code, **op):
        with self.assertRaises(sc.OpError) as e:
            sc.apply_op(self.st, op)
        self.assertEqual(e.exception.code, code)

    def test_edit(self):
        new, bid, before, after = self.op(type="edit", block="b5", text="Два стуки у вікно.")
        self.assertEqual((bid, before, after), ("b5", "Стук у вікно.", "Два стуки у вікно."))
        self.assertIn("Два стуки", sc.export(new))
        self.assertEqual(sc.export(self.st), sc.normalize(SEVEN))   # input untouched

    def test_variants(self):
        s1, *_ = sc.apply_op(self.st, {"type": "add_variant", "block": "b5", "text": "Тиша."})
        b = s1["blocks"][4]
        self.assertEqual((b["active"], len(b["variants"])), ("v2", 2))
        self.assertIn("Тиша.", sc.export(s1))
        s2, *_ = sc.apply_op(s1, {"type": "activate", "block": "b5", "variant": "v1"})
        self.assertEqual(sc.export(s2), sc.export(self.st))
        with self.assertRaises(sc.OpError) as e:
            sc.apply_op(s2, {"type": "drop_variant", "block": "b5", "variant": "v1"})
        self.assertEqual(e.exception.code, "active_variant")
        s3, *_ = sc.apply_op(s2, {"type": "drop_variant", "block": "b5", "variant": "v2"})
        self.assertEqual(s3, self.st)

    def test_insert_remove_move(self):
        s1, bid, _, _ = self.op(type="insert", after="b3", kind="action", text="Блискавка.")
        self.assertEqual((bid, s1["next"]), ("b7", 8))
        self.assertEqual([b["id"] for b in s1["blocks"]][3], "b7")
        s0, bid, _, _ = sc.apply_op(s1, {"type": "insert", "after": "", "kind": "scene", "text": "НАТ. ДАХ"})
        self.assertEqual(s0["blocks"][0]["id"], "b8")
        s2, *_ = sc.apply_op(s1, {"type": "remove", "block": "b7"})
        self.assertEqual(sc.export(s2), sc.export(self.st))
        s3, *_ = self.op(type="move", block="b6", after="")
        self.assertEqual([b["id"] for b in s3["blocks"]], ["b6", "b1", "b2", "b3", "b4", "b5"])
        s4, *_ = self.op(type="move", block="b1", after="b6")
        self.assertEqual([b["id"] for b in s4["blocks"]][-1], "b1")

    def test_refusals(self):
        self.refused("bad_op", type="explode")
        self.refused("no_block", type="edit", block="b99", text="x")
        self.refused("bad_op", type="edit", block="b1", text="   ")
        self.refused("no_variant", type="activate", block="b1", variant="v9")
        self.refused("no_block", type="move", block="b1", after="b99")
        self.refused("bad_op", type="move", block="b1", after="b1")
        self.refused("bad_op", type="insert", after="", kind="song", text="x")
        self.refused("no_version", type="restore", hash="0" * 64)


class Store(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.store = sc.ScriptStore(self.tmp.name, max_scripts=2)

    def tearDown(self):
        self.tmp.cleanup()

    def test_history_and_restore(self):
        sid, h1, st1 = self.store.create("Олена", "Дощ", SEVEN)
        self.assertRegex(sid, r"^[0-9a-f]{16}$")
        h2, st2, _ = self.store.apply(sid, "Олена", h1, {"type": "edit", "block": "b5", "text": "Тиша."})
        h3, st3, log = self.store.apply(sid, "Агент", h2, {"type": "add_variant", "block": "b3", "text": "Сухо.", "junk": "x" * 99})
        self.assertEqual([e["seq"] for e in log], [1, 2, 3])
        self.assertEqual([e["prev"] for e in log], ["", h1, h2])   # the chain
        self.assertEqual(log[2]["op"], {"type": "add_variant", "block": "b3"})   # unknown and text fields not logged
        self.assertEqual((log[1]["before"], log[1]["after"]), ("Стук у вікно.", "Тиша."))
        h4, st4, log = self.store.apply(sid, "Олена", h3, {"type": "restore", "hash": h1})
        self.assertEqual((h4, st4), (h1, st1))   # the same blocks come back
        self.assertEqual(len(log), 4)
        h5, st5, _ = self.store.apply(sid, "Олена", h4, {"type": "restore", "hash": h3})
        self.assertEqual((h5, st5), (h3, st3))   # restore forward too: variants and active intact
        self.assertEqual(self.store.head(sid)[0], h3)
        self.assertEqual(len(list((Path(self.tmp.name) / "scripts" / sid / "snaps").iterdir())), 3)   # deduped

    def test_stale_and_same(self):
        sid, h1, _ = self.store.create("Олена", "", SEVEN)
        self.store.apply(sid, "А", h1, {"type": "edit", "block": "b1", "text": "x"})
        for base, op, code in ((h1, {"type": "edit", "block": "b1", "text": "y"}, "stale"),
                               (self.store.head(sid)[0], {"type": "edit", "block": "b1", "text": "x"}, "same_state")):
            with self.assertRaises(sc.OpError) as e:
                self.store.apply(sid, "Б", base, op)
            self.assertEqual(e.exception.code, code)
        self.assertEqual(len(self.store.log(sid)), 2)

    def test_caps_and_bad_ids(self):
        self.store.create("А", "", "a")
        self.store.create("А", "", "b")
        with self.assertRaises(sc.OpError) as e:
            self.store.create("А", "", "c")
        self.assertEqual(e.exception.code, "full")
        for sid in ("../x", "0" * 16, "ZZ"):
            with self.assertRaises(sc.OpError) as e:
                self.store.head(sid)
            self.assertEqual(e.exception.code, "no_script")


if __name__ == "__main__":
    unittest.main(verbosity=1)
