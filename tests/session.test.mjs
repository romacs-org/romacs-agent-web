import assert from "node:assert/strict";
import test from "node:test";
import {loadHistory, mergeOpenedSession} from "../web/session.js";

test("loadHistory returns normalized units on success", async () => {
  const result = await loadHistory(
    async () => ({units: [{seq: 3, events: []}], from: 2, reset: false}),
    {id: "s1", upto: 3, turns: 3},
  );
  assert.deepEqual(result, {units: [{seq: 3, events: []}], from: 2, reset: false, unsupported: false});
});

test("loadHistory treats unsupported history as live-only instead of throwing", async () => {
  const err = Object.assign(new Error("This session's records are in a journal: it has no history served"), {
    code: -32013,
    kind: "unsupported",
  });
  const result = await loadHistory(async () => { throw err; }, {id: "s1", upto: 10, turns: 3});
  assert.deepEqual(result, {units: [], from: null, reset: false, unsupported: true});
});

test("loadHistory rethrows non-unsupported errors", async () => {
  const err = Object.assign(new Error("disconnected"), {kind: "disconnected"});
  await assert.rejects(() => loadHistory(async () => { throw err; }, {id: "s1", upto: 10, turns: 3}), err);
});

test("mergeOpenedSession opens unsupported history cleanly for a fresh session", () => {
  const reply = {cursor: {seq: 42, epoch: "run-1", adapter: 1}};
  const history = {units: [], from: null, reset: false, unsupported: true};
  assert.deepEqual(mergeOpenedSession(null, reply, history), {
    cursor: reply.cursor,
    units: [],
    from: null,
    seq: 42,
    historyUnsupported: true,
  });
});

test("mergeOpenedSession preserves live units across same-epoch reconnect when history is unsupported", () => {
  const prev = {
    cursor: {seq: 10, epoch: "run-1", adapter: 1},
    seq: 14,
    units: [{seq: 12, events: [{type: "delta", text: "hi"}]}],
  };
  const reply = {cursor: {seq: 15, epoch: "run-1", adapter: 1}};
  const history = {units: [], from: null, reset: false, unsupported: true};
  const merged = mergeOpenedSession(prev, reply, history);
  assert.equal(merged.seq, 15);
  assert.equal(merged.historyUnsupported, true);
  assert.deepEqual(merged.units, prev.units);
});

test("mergeOpenedSession clears live units when epoch changes on reconnect", () => {
  const prev = {
    cursor: {seq: 10, epoch: "run-1", adapter: 1},
    seq: 14,
    units: [{seq: 12, events: [{type: "delta", text: "hi"}]}],
  };
  const reply = {cursor: {seq: 2, epoch: "run-2", adapter: 1}};
  const history = {units: [], from: null, reset: false, unsupported: true};
  const merged = mergeOpenedSession(prev, reply, history);
  assert.equal(merged.seq, 2);
  assert.equal(merged.historyUnsupported, true);
  assert.deepEqual(merged.units, []);
});
