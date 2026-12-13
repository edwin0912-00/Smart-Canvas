import { test } from "node:test"; import assert from "node:assert";
import { checkOrder } from "../src/graph.js";
test("cycle, done-after-pending, orphan", () => {
  const n = [{id:"a",status:"done"},{id:"b",status:"wait"},{id:"c",status:"done"},{id:"d",status:"done"},{id:"x",status:"done"}];
  const e = [{from:"a",to:"b"},{from:"b",to:"c"},{from:"c",to:"d"},{from:"d",to:"c"}];
  const codes = checkOrder(n, e).map(p => p.code).sort();
  assert.deepEqual(codes, ["cycle","done_after_pending","orphan"]);
});
test("clean graph passes", () => {
  assert.deepEqual(checkOrder([{id:"a",status:"done"},{id:"b",status:"done"}],[{from:"a",to:"b"}]), []);
});
