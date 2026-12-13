"""Inline the scripts and data into the two pages -> page/dist/.

    page/index.html       + src/graph.js + board.json       -> page/dist/index.html
    page/storyboard.html  + src/logic.js + storyboard.json  -> page/dist/storyboard.html

Usage:
    python3 page/build.py                                      both pages, default inputs
    python3 page/build.py [board.json] [out.html]              the canvas page only
    python3 page/build.py --storyboard [storyboard.json] [out.html]   the storyboard page only
"""
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
GRAPH_MARK, BOARD_MARK = "/*GRAPH_JS*/", "/*BOARD_JSON*/"
LOGIC_MARK, STORY_MARK = "/*LOGIC_JS*/", "/*STORYBOARD_JSON*/"
LONG_DASH = "[" + chr(0x2013) + chr(0x2014) + chr(0x2212) + "]"   # en dash, em dash, minus sign


def plain_script(path):
    """A module as a plain script: 'export' comes off; any other export or import form cannot run, so the build stops."""
    src = re.sub(r"^export\s+", "", path.read_text(encoding="utf-8"), flags=re.M)
    if re.search(r"^\s*(export|import)\b", src, re.M):
        sys.exit(f"build: {path.relative_to(ROOT)} has export/import forms that a plain script cannot run")
    return src


def inline(page, marks, name):
    """Put each replacement where its mark stands. Every mark must be in the page exactly once."""
    for mark in marks:
        if page.count(mark) != 1:
            sys.exit(f"build: {name} must contain {mark} exactly once")
    for mark, text in marks.items():
        page = page.replace(mark, text)
    return page


def json_text(data):
    # every "<" becomes the JSON escape for U+003C, so the data can never close the script block
    return json.dumps(data, ensure_ascii=False, separators=(",", ":")).replace("<", "\\u003c")


def write(html, out):
    out = Path(out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(html, encoding="utf-8")
    return out


def build(board_path, out_path):
    page = (ROOT / "page/index.html").read_text(encoding="utf-8")
    # graph.js is an ES module for node --test; the page loads it as a plain script
    graph = plain_script(ROOT / "src/graph.js")

    # long dashes are banned in code and copy; the project data is the owner's and is left as is
    if re.search(LONG_DASH, page + graph):
        sys.exit("build: long dash in page/index.html or src/graph.js")

    board = json.loads(Path(board_path).read_text(encoding="utf-8"))
    if not isinstance(board.get("nodes"), list) or not isinstance(board.get("edges"), list):
        sys.exit("build: board.json needs 'nodes' and 'edges' lists")

    html = inline(page, {GRAPH_MARK: graph.strip(), BOARD_MARK: json_text(board)}, "page/index.html")
    out = write(html, out_path)
    print(f"built {out}: {len(board['nodes'])} nodes, {len(board['edges'])} edges, {len(html.encode('utf-8')) // 1024} KB")


def build_storyboard(story_path, out_path):
    page = (ROOT / "page/storyboard.html").read_text(encoding="utf-8")
    logic = plain_script(ROOT / "src/logic.js")

    if re.search(LONG_DASH, page + logic):
        sys.exit("build: long dash in page/storyboard.html or src/logic.js")

    story = json.loads(Path(story_path).read_text(encoding="utf-8"))
    for key in ("shots", "junctions", "rules"):
        if not isinstance(story.get(key), list):
            sys.exit(f"build: storyboard.json needs a '{key}' list")

    html = inline(page, {LOGIC_MARK: logic.strip(), STORY_MARK: json_text(story)}, "page/storyboard.html")
    out = write(html, out_path)
    print(f"built {out}: {len(story['shots'])} shots, {len(story['junctions'])} junctions, {len(html.encode('utf-8')) // 1024} KB")


def main(args):
    board, dist = ROOT / "page/board.json", ROOT / "page/dist/index.html"
    story, story_dist = ROOT / "fixtures/seven_rain/storyboard.json", ROOT / "page/dist/storyboard.html"
    if args[:1] == ["--storyboard"]:
        rest = args[1:]
        build_storyboard(rest[0] if rest else story, rest[1] if len(rest) > 1 else story_dist)
    elif args:
        build(args[0], args[1] if len(args) > 1 else dist)
    else:
        build(board, dist)
        build_storyboard(story, story_dist)


if __name__ == "__main__":
    main(sys.argv[1:])
