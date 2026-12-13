import assert from "node:assert/strict";
import test from "node:test";
import {watchWorkflows} from "../web/workflows.js";

test("workflow reads stop on navigation and when hidden, ignoring late replies", async t => {
  const reads = [], shown = [];
  globalThis.document = new EventTarget();
  t.after(() => delete globalThis.document);
  t.mock.method(globalThis, "fetch", (url, {signal}) => {
    const read = Promise.withResolvers();
    reads.push({url, signal, ...read});
    return read.promise;
  });
  const watch = watchWorkflows(runs => shown.push(runs));
  t.after(() => watch(null));
  watch("a");
  watch("a");
  watch("b");
  assert.equal(reads.length, 2);
  assert.equal(reads[0].signal.aborted, true);
  assert.equal(reads[1].url, "/workflows?id=b");
  reads[1].resolve({ok: true, json: async () => ["b"]});
  reads[0].resolve({ok: true, json: async () => ["a"]});
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(shown, [[], [], ["b"]]);
  document.hidden = true;
  document.dispatchEvent(new Event("visibilitychange"));
  assert.equal(reads[1].signal.aborted, true);
  document.hidden = false;
  document.dispatchEvent(new Event("visibilitychange"));
  assert.equal(reads[2].url, "/workflows?id=b");
  watch(null);
  assert.equal(reads[2].signal.aborted, true);
  assert.deepEqual(shown.at(-1), []);
});
