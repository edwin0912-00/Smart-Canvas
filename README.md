# Smart Canvas

Map the decisions behind a scene, then test what happens if a character changes course. The sample board tracks a night drive through seven shots.

[Open the board](page/dist/index.html) · [Storyboard](page/dist/storyboard.html) · [Continuity rules](src/logic.js)

<img src="docs/index.png" width="49%" alt="A seven-node production graph"> <img src="docs/storyboard.png" width="49%" alt="Seven shots and the choices between them">

## Run locally

```sh
python3 page/build.py
python3 server/serve.py --port 4190
```

Visit http://127.0.0.1:4190/ for the board, `/storyboard` for shot continuity or `/script` for the script editor. The development server records interactions locally for replay. Use synthetic material and keep it on loopback. Optional AI features require a separately configured CLI.

## What breaks if the driver gets out?

When a character acts at a junction between shots (for example, stepping out into heavy rain), `Canvas` propagates state facts forward (`who_where`, `door`, `window`, `light`, `sound`, `emotion`, `props`), detects broken rules or next-shot contradictions, suggests the nearest compatible variant (`replaceVariant`), and computes the smallest set of up to 3 neighbor-shot edits that unlocks a blocked variant (`fixLogic`).

![Canvas continuity verdicts and fixLogic patch for fixtures/seven_rain/storyboard.json](docs/seven-rain-flow.png)
*Fixture diagram generated directly from `checkVariant()` and `fixLogic()` on the included synthetic storyboard fixture (`fixtures/seven_rain/storyboard.json`).*

## Run the test suite

From the repository root:

```bash
node --test
python3 -B -m unittest discover -s test
```

Verified output summary:

```text
Node: 63 passed
Python: 53 passed
```

## Example: check continuity, suggest replacement, and compute minimal fix

Run from `Canvas/` against the included synthetic fixture (`fixtures/seven_rain/storyboard.json`):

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

- `src/logic.js` — `flatten`, `nest`, `diffFacts`, `simulate`, `previewVariant`, `checkVariant`, `replaceVariant`, `fixLogic`, `applyFix`, `domainOf`, `withVariant`.
- `src/graph.js` — `checkOrder(nodes, edges)` detecting `cycle`, `done_after_pending`, and `orphan`.
- `fixtures/seven_rain/storyboard.json` — Synthetic 7-shot, 2-junction, 7-rule fixture.
- `test/logic.test.js`, `test/graph.test.js` — 48 Node test cases covering every failure code in `CODES`.
- `docs/seven-rain-flow.png` — Continuity graph rendered from `fixtures/seven_rain/storyboard.json`.

The private campaign board was replaced by synthetic data. IBM Plex fonts by IBM use the SIL Open Font License.

## Authorship and rights

Original project code by [Edwin Novak](https://github.com/edwin0912-00). Publication grants no additional license to reuse, modify or redistribute this work. Existing licenses, contributor rights and third-party notices remain in effect.
