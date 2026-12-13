import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";

const ROOT = new URL("..", import.meta.url).pathname;
const read = p => readFileSync(join(ROOT, p), "utf8");
const plainScripts = html => [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);   // the page's own scripts, not the JSON data block
const topNames = code => new Set([...code.matchAll(/^(?:async\s+)?(?:function\*?|const|let|var|class)\s+([A-Za-z_$][\w$]*)/gm)].map(m => m[1]));

test("the storyboard page keeps every design token of the canvas page", () => {
  const tokens = html => /:root\{([^}]*)\}/.exec(html)[1].split(";").map(d => d.trim()).filter(Boolean);
  const story = tokens(read("page/storyboard.html"));
  for (const d of tokens(read("page/index.html"))) assert.ok(story.includes(d), "missing token: " + d);
});

test("page/dist/storyboard.html is what the build makes (G5)", () => {
  const dir = mkdtempSync(join(tmpdir(), "sb-")), out = join(dir, "storyboard.html");
  try {
    execFileSync("python3", ["page/build.py", "--storyboard", "fixtures/seven_rain/storyboard.json", out], { cwd: ROOT, stdio: "pipe" });
    assert.ok(readFileSync(out, "utf8") === read("page/dist/storyboard.html"), "page/dist/storyboard.html is stale: run python3 page/build.py and commit it");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the built page: marks are replaced, data is JSON, scripts are plain and parse", () => {
  const html = read("page/dist/storyboard.html");
  for (const mark of ["/*LOGIC_JS*/", "/*STORYBOARD_JSON*/"]) assert.equal(html.includes(mark), false, mark);
  const data = JSON.parse(/<script id="sb-data" type="application\/json">([\s\S]*?)<\/script>/.exec(html)[1]);
  assert.deepEqual(Object.keys(data).sort(), ["id", "junctions", "rules", "shots", "source", "title"]);
  const scripts = plainScripts(html);
  assert.equal(scripts.length, 2);
  for (const code of scripts) { assert.equal(/^\s*(export|import)\b/m.test(code), false); new vm.Script(code); }   // syntax only
});

test("logic.js and the page script share one scope: no name is declared twice", () => {
  const logic = read("src/logic.js").replace(/^export\s+/gm, "");
  const page = plainScripts(read("page/storyboard.html")).at(-1);
  const clash = [...topNames(logic)].filter(n => topNames(page).has(n));
  assert.deepEqual(clash, []);
});
