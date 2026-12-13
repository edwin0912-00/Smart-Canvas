"""Tests for server/ai.py with a stand-in claude binary. python3 test/test_ai.py

The stand-in answers like `claude -p --output-format json` and records its arguments.
"""
import json
import os
import stat
import sys
import tempfile
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "server"))
import ai  # noqa: E402
import scripts as sc  # noqa: E402

FAKE = r'''#!/usr/bin/env python3
import json, os, sys
args = sys.argv[1:]
prompt = args[args.index("-p") + 1]
log = os.environ.get("FAKE_LOG")
if log:
    with open(log, "a") as f:
        f.write(json.dumps(args) + "\n")
mode = open(os.environ["FAKE_MODE"]).read().strip() if os.environ.get("FAKE_MODE") else "ok"
if mode == "auth":
    print(json.dumps({"is_error": True, "api_error_status": 401, "result": "Failed to authenticate."})); sys.exit(1)
if mode == "junk":
    print(json.dumps({"is_error": False, "result": "I cannot help with that."})); sys.exit(0)
if "short animated film" in prompt:
    text = "TITLE: «Світлячок для Мрії»\n\nСЦЕНА 1. ЛІС \u2014 НІЧ\n\nЛисичка Мрія ловить світлячка в банку.\n\nМРІЯ\nСвіти для мене!"
elif "3 different alternatives" in prompt:
    text = "```json\n" + json.dumps({"variants": ["Варіант А.", "Варіант А.", "Варіант \u2014 Б.", 5]}) + "\n```"
else:
    text = json.dumps({"notes": [{"block": "b2", "code": "tells", "fix": "Мрія відпускає світлячка."},
                                 {"block": "b99", "code": "tells", "fix": "x"},
                                 {"block": "b3", "code": "boring", "fix": "x"},
                                 {"block": "b1", "code": "weak_hook", "fix": None}]})
print(json.dumps({"is_error": False, "result": text}))
'''


def wait(jobs, jid, limit=10):
    end = time.time() + limit
    while time.time() < end:
        j = jobs.get(jid)
        if j["state"] != "running":
            return j
        time.sleep(0.02)
    raise AssertionError("job still running")


class AI(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        d = Path(self.tmp.name)
        fake = d / "claude"
        fake.write_text(FAKE, encoding="utf-8")
        fake.chmod(fake.stat().st_mode | stat.S_IEXEC)
        self.mode = d / "mode"
        self.mode.write_text("ok")
        self.log = d / "args.jsonl"
        os.environ["FAKE_MODE"], os.environ["FAKE_LOG"] = str(self.mode), str(self.log)
        self.store = sc.ScriptStore(d / "data")
        self.jobs = ai.Jobs(self.store, binary=str(fake), workdir=self.tmp.name)

    def tearDown(self):
        os.environ.pop("FAKE_MODE", None)
        os.environ.pop("FAKE_LOG", None)
        self.tmp.cleanup()

    def args(self):
        return [json.loads(l) for l in self.log.read_text().splitlines()]

    def test_idea_makes_a_script(self):
        j = wait(self.jobs, self.jobs.idea("Олена", "", "мультик про лисичку в стилі дісней"))
        self.assertEqual(j["state"], "done", j)
        head, state, log = self.store.head(j["result"]["id"])
        self.assertEqual([b["kind"] for b in state["blocks"]], ["scene", "action", "dialogue"])
        self.assertEqual(state["title"], "Світлячок для Мрії")
        self.assertEqual(state["blocks"][0]["variants"][0]["text"], "СЦЕНА 1. ЛІС - НІЧ")   # long dash replaced
        self.assertEqual(log[0]["who"], "Олена · Opus")
        self.assertEqual((log[0]["op"]["ai"], log[0]["before"]), ("opus", "мультик про лисичку в стилі дісней"))
        self.assertIn("animation", log[0]["op"]["skills"])
        a = self.args()[0]
        self.assertEqual(a[a.index("--model") + 1], "opus")
        self.assertEqual(a[a.index("--tools") + 1], "")
        for flag in ("--strict-mcp-config", "--no-session-persistence"):
            self.assertIn(flag, a)
        system = a[a.index("--system-prompt") + 1]
        self.assertIn("# story", system)
        self.assertIn("ORIGINAL characters", system)
        self.assertIn("<data>", a[a.index("-p") + 1])

    def test_variants_are_added_inactive(self):
        sid, h1, _ = self.store.create("Олена", "", "Ліс.\n\nЛисичка біжить.")
        j = wait(self.jobs, self.jobs.variants("Олена", sid, "b2"))
        self.assertEqual(j["state"], "done", j)
        self.assertEqual(j["result"]["count"], 2)   # duplicate and non-string dropped
        _, state, log = self.store.head(sid)
        b = state["blocks"][1]
        self.assertEqual((b["active"], [v["text"] for v in b["variants"]]), ("v1", ["Лисичка біжить.", "Варіант А.", "Варіант - Б."]))
        self.assertEqual((log[-1]["who"], log[-1]["op"]["ai"]), ("Олена · Sonnet", "sonnet"))
        a = self.args()[0]
        self.assertEqual(a[a.index("--model") + 1], "sonnet")

    def test_drama_notes_are_cleaned_and_fixes_land(self):
        sid, _, _ = self.store.create("Олена", "", "Ліс.\n\nЛисичка каже, що їй сумно.\n\nКінець.")
        j = wait(self.jobs, self.jobs.drama("Олена", sid))
        self.assertEqual(j["state"], "done", j)
        self.assertEqual(j["result"]["notes"], [{"block": "b2", "code": "tells", "fixed": True},
                                                {"block": "b1", "code": "weak_hook", "fixed": False}])
        _, state, log = self.store.head(sid)
        self.assertEqual(state["blocks"][1]["variants"][1]["text"], "Мрія відпускає світлячка.")
        self.assertEqual(state["blocks"][1]["active"], "v1")
        self.assertEqual(log[-1]["op"]["code"], "tells")

    def test_errors(self):
        sid, _, _ = self.store.create("Олена", "", "Ліс.")
        self.mode.write_text("auth")
        self.assertEqual(wait(self.jobs, self.jobs.variants("А", sid, "b1"))["code"], "ai_auth")
        self.mode.write_text("junk")
        self.assertEqual(wait(self.jobs, self.jobs.drama("А", sid))["code"], "ai_bad_output")
        for fn, code in ((lambda: self.jobs.variants("А", sid, "b9"), "no_block"),
                         (lambda: self.jobs.idea("А", "", "   "), "bad_op"),
                         (lambda: self.jobs.idea("А", "", "x" * (ai.MAX_IDEA + 1)), "too_big"),
                         (lambda: self.jobs.drama("А", "0" * 16), "no_script")):
            with self.assertRaises((ai.AIError, sc.OpError)) as e:
                fn()
            self.assertEqual(e.exception.code, code)
        self.assertEqual(len(self.store.log(sid)), 1)   # failed jobs write nothing

    def test_limits(self):
        sid, _, _ = self.store.create("Олена", "", "Ліс.")
        self.jobs.jobs["x" * 16] = {"id": "x" * 16, "task": "drama", "script": sid, "state": "running"}
        with self.assertRaises(ai.AIError) as e:
            self.jobs.drama("А", sid)
        self.assertEqual(e.exception.code, "ai_busy")   # one per script
        self.jobs.jobs.clear()
        self.jobs.hourly = 1
        wait(self.jobs, self.jobs.drama("А", sid))
        with self.assertRaises(ai.AIError) as e:
            self.jobs.drama("А", sid)
        self.assertEqual(e.exception.code, "ai_quota")
        self.assertIsNone(self.jobs.get("../etc"))


if __name__ == "__main__":
    unittest.main(verbosity=1)
