import assert from "node:assert/strict";
import test from "node:test";
import {loadHistory, mergeOpenedSession, Session} from "../web/session.js";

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

const cursor = {seq: 10, epoch: "one", adapter: "v1"};
const row = {id: "s", workers: {seq: 10, running: ["a"]}};
const reply = {cursor, row, pending: [], revision: 0};
const task = {type: "task", state: "started", id: "a", subagent: true, title: "Audit"};

test("activity and approvals are live before history, replay enriches without duplicating", async () => {
  const history = Promise.withResolvers();
  const client = {paged: async method => method.endsWith("open") ? reply : history.promise};
  const session = new Session("s", row);
  const loading = session.start(client);
  session.notify("agents/pending.added", {revision: 1, request: {handle: {id: "q"}}});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(session.pending.size, 1);
  assert.equal(session.running.length, 1);
  const progress = {type: "task", id: "a", state: "progress", activity: "Read"};
  const live = {seq: 11, revision: 2, events: [progress]};
  session.notify("agents/event", live);
  assert.equal(session.running[0].activity, "Read");
  history.resolve({cursor, units: [{seq: 10, events: [task]}]});
  await loading;
  session.notify("agents/event", live);
  assert.deepEqual(session.running, [{id: "a", title: "Audit", activity: "Read"}]);
  assert.deepEqual(session.units.map(u => u.seq), [10, 11]);
  session.notify("agents/session.changed", {revision: 3, row: {...row, workers: {seq: 11, running: []}}});
  assert.deepEqual(session.running, []);
});

test("a stale history adapter asks for a clean open", async () => {
  const client = {paged: async method => method.endsWith("open") ? reply :
    {cursor: {...cursor, adapter: "old"}, units: [{seq: 2, events: [task]}]}};
  const session = new Session("s", row);
  assert.equal(await session.start(client), "reset");
  assert.deepEqual(session.units, []);
});

test("snapshot-only agent retains progress when history lacks its start", async () => {
  const history = Promise.withResolvers();
  const client = {paged: async method => method.endsWith("open") ? reply : history.promise};
  const session = new Session("s", row);
  const started = session.start(client);
  session.notify("agents/event", {revision: 1, seq: 11, events: [
    {type: "task", id: "a", state: "progress", activity: "Searching", title: "Check"},
  ]});
  history.resolve({cursor, units: []});
  await started;
  assert.equal(session.running[0].activity, "Searching");
  assert.equal(session.notify("agents/event", {revision: 3, seq: 13, events: []}), "reset");
});

test("older pages use the negative from cursor once and keep concurrent events", async () => {
  const page = Promise.withResolvers();
  const client = {paged: async (method, params) => {
    if (method.endsWith("open")) return reply;
    if (params.upto === 10) return {cursor, from: -50, units: [{seq: -42, events: []}]};
    assert.equal(params.upto, -51);
    return page.promise;
  }};
  const session = new Session("s", row);
  await session.start(client);
  const loading = session.earlier(client);
  assert.equal(await session.earlier(client), undefined);
  session.notify("agents/event", {revision: 1, seq: 11, events: []});
  page.resolve({cursor, units: [{seq: -60, events: [task]}]});
  await loading;
  assert.deepEqual(session.units.map(u => u.seq), [-60, -42, 11]);
  assert.equal(session.running[0].title, "Audit");
});
