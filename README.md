# Smart Canvas

Map the decisions behind a scene, then test what happens if a character changes course. The sample board tracks a night drive through seven shots.

When the local server is running, the app serves the Board at `/`, the Storyboard at `/storyboard`, and the Script editor at `/script`. The generated `page/dist/*.html` files are embedded page fragments and should be opened through the server. See [Run locally](#run-locally) and the [continuity rules](src/logic.js).

<p align="center">
<img src="docs/index.png" width="49%" alt="A seven-node production graph"><br>
<em>Production graph built from <code>page/board.json</code>.</em>
</p>

<p align="center">
<img src="docs/storyboard.png" width="49%" alt="Seven shots and the choices between them"><br>
<em>Storyboard built from <code>fixtures/seven_rain/storyboard.json</code>.</em>
</p>

## Run locally

```sh
python3 page/build.py
python3 server/serve.py --port 4190
```

Visit http://127.0.0.1:4190/ for the board, `/storyboard` for shot continuity or `/script` for the script editor. The development server records interactions locally for replay. Use synthetic material and keep it on loopback.

The optional `/script` AI actions (idea to script, block variants, and drama notes) call the local Claude CLI with the `opus` and `sonnet` model aliases. Configure it with `CANVAS_CLAUDE`, `claude` on `PATH`, or the fallback `~/.local/bin/claude`; you need your own logged-in Claude account, and calls use its limits or may incur costs. AI actions on `/` and `/storyboard` are available only when the host provides `window.claude.use`.

## What breaks if the driver gets out?

When a character acts at a junction between shots (for example, stepping out into heavy rain), `Canvas` propagates state facts forward (`who_where`, `door`, `window`, `light`, `sound`, `emotion`, `props`), detects broken rules or next-shot contradictions, suggests the nearest compatible variant (`replaceVariant`), and computes the smallest set of up to 3 neighbor-shot edits that unlocks a blocked variant (`fixLogic`).

![Canvas continuity verdicts and fixLogic patch for fixtures/seven_rain/storyboard.json](docs/seven-rain-flow.png)
*Fixture diagram generated directly from `checkVariant()` and `fixLogic()` on the included synthetic storyboard fixture (`fixtures/seven_rain/storyboard.json`). The diagram's `48/48` note refers to the logic and graph Node tests used for the illustration; the full suite has 63 Node and 53 Python test cases.*

## Run the test suite

From the repository root:

```bash
node --test
python3 -B -m unittest discover -s test
```

Current test-case counts:

```text
Node: 63
Python: 53
```

## Example: check continuity, suggest replacement, and compute minimal fix

Run from the repository root against the included synthetic fixture (`fixtures/seven_rain/storyboard.json`):

```bash
node -e '
import { readFileSync } from "node:fs";
import { checkVariant, replaceVariant, fixLogic, applyFix, simulate } from "./src/logic.js";

const sb = JSON.parse(readFileSync("./fixtures/seven_rain/storyboard.json", "utf8"));
console.log("j1/step_out:", JSON.stringify(checkVariant(sb, "j1", "step_out")));
console.log("replace j1/step_out:", replaceVariant(sb, "j1", "step_out"));

const fix = fixLogic(sb, "j1", "step_out");
console.log("fixLogic j1/step_out:", JSON.stringify(fix));

const fixed = applyFix(sb, fix.edits);
console.log("after fix errors:", simulate(fixed, { j1: "step_out", j2: "inside" }).errors);
'
```

Verified output:

```text
j1/step_out: {"ok":false,"reasons":[{"code":"rule_requires","rule":"r_exit_door","step":"junction"},{"code":"contradicts_next","path":"who_where.Детектив","effect":"надворі","next":"в машині","shot":"s5"}]}
replace j1/step_out: wait
fixLogic j1/step_out: {"edits":[{"shot":"s4","path":"door.водія","from":"замкнено","to":"відімкнено"},{"shot":"s5","path":"who_where.Детектив","from":"в машині","to":"надворі"}]}
after fix errors: []
```

## Example: check shot graph ordering (`src/graph.js`)

```bash
node -e '
import { checkOrder } from "./src/graph.js";
const nodes = [{id:"a",status:"done"},{id:"b",status:"wait"},{id:"c",status:"done"},{id:"d",status:"done"},{id:"x",status:"done"}];
const edges = [{from:"a",to:"b"},{from:"b",to:"c"},{from:"c",to:"d"},{from:"d",to:"c"}];
console.log(JSON.stringify(checkOrder(nodes, edges)));
'
```

Verified output (synthetic graph with cycle, premature `done`, and orphan node):

```text
[{"code":"cycle","ids":["c","d"]},{"code":"done_after_pending","ids":["c"]},{"code":"orphan","ids":["x"]}]
```

## Files

The repository contains 39 tracked files:

```text
.gitignore
README.md
package.json
docs/index.png
docs/seven-rain-flow.png
docs/storyboard.png
fixtures/seven_rain/storyboard.json
ingest/from_canvas40.py
page/board.json
page/build.py
page/dist/index.html
page/dist/storyboard.html
page/index.html
page/script.html
page/storyboard.html
server/ai.py
server/drama/animation.md
server/drama/dialogue.md
server/drama/format.md
server/drama/hook.md
server/drama/plain.md
server/drama/shootable.md
server/drama/story.md
server/player.html
server/recorder.js
server/replay.js
server/replay_core.js
server/scripts.py
server/serve.py
src/graph.js
src/logic.js
test/graph.test.js
test/logic.test.js
test/replay_core.test.js
test/storyboard_page.test.js
test/test_ai.py
test/test_ingest.py
test/test_scripts.py
test/test_serve.py
```

The four Node test files contain 63 cases; the four Python test files contain 53. All bundled board and storyboard data are synthetic. IBM Plex fonts by IBM use the SIL Open Font License.

## Scope and limitations

The app checks continuity and organizes script and storyboard notes; it does not render images or video, and storyboard frames are placeholders. `/script` AI actions require the Claude CLI described above. AI actions on `/` and `/storyboard` require the host-provided `window.claude.use` API.

## Authorship and rights

Original project code by [Edwin Novak](https://github.com/edwin0912-00). Publication grants no additional license to reuse, modify or redistribute this work. Existing licenses, contributor rights and third-party notices remain in effect.
