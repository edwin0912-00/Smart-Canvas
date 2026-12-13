"""Script -> cards -> script, with a hashed, append-only history.

Pure functions (normalize, parse, export, state_hash, block_hash, apply_op) plus ScriptStore,
which keeps one directory per script: log.jsonl (append only) and snaps/<hash>.json.
Spec: docs/superpowers/specs/2026-11-03-script-roundtrip-design.md
"""
from __future__ import annotations

import copy
import hashlib
import json
import os
import re
import secrets
import threading
import time
from pathlib import Path

MAX_TEXT = 200 * 1024        # one script, UTF-8 bytes
MAX_BLOCKS = 400
MAX_VARIANTS = 8
MAX_BLOCK = 8000             # characters in one block
MAX_TITLE = 120
MAX_SCRIPTS = 500
LOG_CAP = 5 * 1024 * 1024    # one script's log.jsonl

KINDS = ("scene", "action", "dialogue")
OPS = ("edit", "add_variant", "add_variants", "activate", "drop_variant", "insert", "remove", "move", "restore")
ID_RE = re.compile(r"^[0-9a-f]{16}$")
HASH_RE = re.compile(r"^[0-9a-f]{64}$")
SCENE_RE = re.compile(r"^(INT\.|EXT\.|INT/EXT|ІНТ\.|НАТ\.|ЕКСТ\.|СЦЕНА\b|SCENE\b|\d+\.\s)", re.I)
COLON_CUE_RE = re.compile(r"^([^:\n]{1,40}):\s+\S")
CTRL_RE = re.compile("[\x00-\x08\x0b-\x1f\x7f]")


class OpError(Exception):
    """A refused op. code is one of the spec's reason codes."""

    def __init__(self, code):
        super().__init__(code)
        self.code = code


# ---------- text ----------

def normalize(text):
    """\\r\\n -> \\n, no trailing spaces, at most one blank line in a row, no blank edges."""
    text = CTRL_RE.sub("", str(text).replace("\r\n", "\n").replace("\r", "\n"))
    lines = [line.rstrip() for line in text.split("\n")]
    return re.sub(r"\n{3,}", "\n\n", "\n".join(lines)).strip("\n")


def cue(first, more):
    """-> speaker name if the paragraph is a line of dialogue, else ''."""
    if more and len(first) <= 40 and any(c.isalpha() for c in first) and first == first.upper():
        return first.strip()
    m = COLON_CUE_RE.match(first)
    return m.group(1).strip() if m and not SCENE_RE.match(first) else ""


def kind_of(par):
    lines = par.split("\n")
    if SCENE_RE.match(lines[0]):
        return "scene", ""
    speaker = cue(lines[0], len(lines) > 1)
    return ("dialogue", speaker) if speaker else ("action", "")


def parse(text, title=""):
    """Script text -> state. Every paragraph is one block with one variant."""
    text = normalize(text)
    if len(text.encode("utf-8")) > MAX_TEXT:
        raise OpError("too_big")
    pars = [p for p in text.split("\n\n") if p.strip()]
    if not pars or len(pars) > MAX_BLOCKS or any(len(p) > MAX_BLOCK for p in pars):
        raise OpError("too_big" if pars else "bad_op")
    blocks = []
    for i, par in enumerate(pars, 1):
        kind, speaker = kind_of(par)
        blocks.append({"id": f"b{i}", "kind": kind, "speaker": speaker, "active": "v1",
                       "variants": [{"id": "v1", "text": par}]})
    return {"title": clean_title(title), "next": len(blocks) + 1, "blocks": blocks}


def clean_title(title):
    return CTRL_RE.sub("", str(title or "")).replace("\n", " ").strip()[:MAX_TITLE] or "Без назви"


def active_text(block):
    return next(v["text"] for v in block["variants"] if v["id"] == block["active"])


def export(state):
    """State -> script text: active variants in order, one blank line apart."""
    return "\n\n".join(active_text(b) for b in state["blocks"])


def canon(state):
    return json.dumps(state, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def state_hash(state):
    return hashlib.sha256(canon(state).encode("utf-8")).hexdigest()


def block_hash(block):
    return hashlib.sha256(active_text(block).encode("utf-8")).hexdigest()[:12]


def view(state):
    """The state as the page gets it: each block also carries the hash of its active text."""
    out = copy.deepcopy(state)
    for b in out["blocks"]:
        b["hash"] = block_hash(b)
    return out


# ---------- ops ----------

def block_text(text):
    text = normalize(text)
    if not text:
        raise OpError("bad_op")
    if len(text) > MAX_BLOCK:
        raise OpError("too_big")
    return text


def find(state, bid):
    for i, b in enumerate(state["blocks"]):
        if b["id"] == bid:
            return i, b
    raise OpError("no_block")


def apply_op(state, op, snaps=None):
    """-> (new state, block id or '', before text, after text). state is not changed.

    snaps(hash) -> state or None; restore needs it.
    """
    if not isinstance(op, dict) or op.get("type") not in OPS:
        raise OpError("bad_op")
    t = op["type"]
    if t == "restore":
        h = op.get("hash")
        old = snaps(h) if isinstance(h, str) and HASH_RE.match(h) and snaps else None
        if old is None:
            raise OpError("no_version")
        return copy.deepcopy(old), "", "", ""

    s = copy.deepcopy(state)
    if t == "insert":
        kind = op.get("kind", "action")
        if kind not in KINDS:
            raise OpError("bad_op")
        if len(s["blocks"]) >= MAX_BLOCKS:
            raise OpError("too_big")
        text = block_text(op.get("text", ""))
        speaker = clean_title(op.get("speaker", ""))[:40] if op.get("speaker") else ""
        at = find(s, op["after"])[0] + 1 if op.get("after") else 0
        bid = f"b{s['next']}"
        s["next"] += 1
        s["blocks"].insert(at, {"id": bid, "kind": kind, "speaker": speaker, "active": "v1",
                                "variants": [{"id": "v1", "text": text}]})
        return s, bid, "", text

    i, b = find(s, op.get("block"))
    before = active_text(b)
    if t == "edit":
        text = block_text(op.get("text", ""))
        for v in b["variants"]:
            if v["id"] == b["active"]:
                v["text"] = text
    elif t == "add_variant":
        if len(b["variants"]) >= MAX_VARIANTS:
            raise OpError("too_big")
        text = block_text(op.get("text", ""))
        vid = "v" + str(1 + max(int(v["id"][1:]) for v in b["variants"]))
        b["variants"].append({"id": vid, "text": text})
        b["active"] = vid
    elif t == "add_variants":   # model proposals: appended, the active variant stays
        texts = op.get("texts")
        if not isinstance(texts, list) or not texts:
            raise OpError("bad_op")
        have = {v["text"] for v in b["variants"]}
        new = []
        for x in texts[:3]:
            x = block_text(x)
            if x not in have:
                have.add(x)
                new.append(x)
        if len(b["variants"]) + len(new) > MAX_VARIANTS:
            raise OpError("too_big")
        top = max(int(v["id"][1:]) for v in b["variants"])
        for k, x in enumerate(new, 1):
            b["variants"].append({"id": f"v{top + k}", "text": x})
        return s, b["id"], before, "\n---\n".join(new)
    elif t == "activate":
        if op.get("variant") not in [v["id"] for v in b["variants"]]:
            raise OpError("no_variant")
        b["active"] = op["variant"]
    elif t == "drop_variant":
        vid = op.get("variant")
        if vid not in [v["id"] for v in b["variants"]]:
            raise OpError("no_variant")
        if vid == b["active"]:
            raise OpError("active_variant")
        b["variants"] = [v for v in b["variants"] if v["id"] != vid]
    elif t == "remove":
        if len(s["blocks"]) == 1:
            raise OpError("bad_op")
        del s["blocks"][i]
        return s, b["id"], before, ""
    elif t == "move":
        after = op.get("after", "")
        if after == b["id"]:
            raise OpError("bad_op")
        del s["blocks"][i]
        at = find(s, after)[0] + 1 if after else 0
        s["blocks"].insert(at, b)
    return s, b["id"], before, active_text(b)


# ---------- store ----------

def now_iso():
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


class ScriptStore:
    """One directory per script under <data>/scripts/<id>/. Writes for one script are serialized."""

    def __init__(self, data_dir, max_scripts=MAX_SCRIPTS, log_cap=LOG_CAP):
        self.root = Path(data_dir) / "scripts"
        self.max_scripts = max_scripts
        self.log_cap = log_cap
        self.lock = threading.RLock()

    def dir(self, sid):
        if not (isinstance(sid, str) and ID_RE.match(sid)):
            raise OpError("no_script")
        return self.root / sid

    def snap(self, sid, h):
        try:
            return json.loads((self.dir(sid) / "snaps" / f"{h}.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None

    def log(self, sid):
        try:
            raw = (self.dir(sid) / "log.jsonl").read_text(encoding="utf-8")
        except OSError:
            raise OpError("no_script")
        return [json.loads(line) for line in raw.splitlines() if line.strip()]

    def head(self, sid):
        """-> (head hash, state, log)."""
        log = self.log(sid)
        h = log[-1]["hash"]
        state = self.snap(sid, h)
        if state is None:
            raise OpError("no_script")
        return h, state, log

    def write(self, sid, entry, state):
        d = self.dir(sid)
        snaps = d / "snaps"
        snaps.mkdir(parents=True, exist_ok=True, mode=0o700)
        path = snaps / f"{entry['hash']}.json"
        if not path.exists():
            tmp = path.with_suffix(".tmp")
            tmp.write_text(canon(state), encoding="utf-8")
            os.replace(tmp, path)
        line = json.dumps(entry, ensure_ascii=False, separators=(",", ":")) + "\n"
        log = d / "log.jsonl"
        if log.exists() and log.stat().st_size + len(line.encode("utf-8")) > self.log_cap:
            raise OpError("too_big")
        with open(log, "a", encoding="utf-8") as f:
            f.write(line)

    def create(self, who, title, text, op=None, before=""):
        state = parse(text, title)
        with self.lock:
            self.root.mkdir(parents=True, exist_ok=True, mode=0o700)
            if sum(1 for p in self.root.iterdir() if ID_RE.match(p.name)) >= self.max_scripts:
                raise OpError("full")
            sid = secrets.token_hex(8)
            h = state_hash(state)
            self.write(sid, {"seq": 1, "at": now_iso(), "who": who, "op": op or {"type": "create"},
                             "block": "", "before": before, "after": "", "prev": "", "hash": h}, state)
        return sid, h, state

    def apply(self, sid, who, base, op):
        """-> (head, state, log). A stale base raises OpError('stale')."""
        with self.lock:
            h, state, log = self.head(sid)
            if base != h:
                raise OpError("stale")
            new, block, before, after = apply_op(state, op, lambda x: self.snap(sid, x))
            nh = state_hash(new)
            if nh == h:
                raise OpError("same_state")
            rec = {k: op[k] for k in ("type", "block", "variant", "after", "kind", "hash", "ai", "code") if isinstance(op.get(k), str)}
            entry = {"seq": log[-1]["seq"] + 1, "at": now_iso(), "who": who, "op": rec,
                     "block": block, "before": before, "after": after, "prev": h, "hash": nh}
            self.write(sid, entry, new)
            log.append(entry)
            return nh, new, log

    def apply_head(self, sid, who, op):
        """apply() on whatever the head is now: for model results that land after people kept editing."""
        with self.lock:
            return self.apply(sid, who, self.head(sid)[0], op)
