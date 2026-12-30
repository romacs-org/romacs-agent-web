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
    if (params.upto == null) return {cursor, from: -50, units: [{seq: -42, events: []}]};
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

test("reopening checks live state, reuses history and fills only a same-epoch gap", async () => {
  const recent = new Map();
  const reads = [];
  async function visit(seq, epoch = "one") {
    const session = new Session("s", row);
    const current = {...cursor, seq, epoch};
    await session.start({paged: async (method, params) => {
      if (method.endsWith("open")) return {...reply, cursor: current, queue: [{id: seq}]};
      reads.push(params);
      return {cursor: current, units: [{seq, events: []}], from: -10};
    }}, null, recent);
    assert.deepEqual(session.queue, [{id: seq}]);
    return session.units.map(unit => unit.seq);
  }
  assert.deepEqual(await visit(10), [10]);
  assert.deepEqual(await visit(10), [10]);
  assert.deepEqual(await visit(11), [10, 11]);
  assert.deepEqual(await visit(12, "two"), [12]);
  // Each is asked with the open; only another run's is asked for again.
  assert.deepEqual(reads, [{id: "s", turns: 3}, {id: "s", after: 10}, {id: "s", after: 10},
    {id: "s", after: 11}, {id: "s", upto: 12, turns: 3}]);
});

test("the history is asked for with the open, and again when that one does not end where it does", async () => {
  const visit = async beside => {
    const asked = [];
    const session = new Session("s", row);
    const units = [{seq: 10, events: []}];
    const loading = session.start({paged: async (method, {upto}) => {
      asked.push([method.split(".").pop(), upto]);
      return method.endsWith("open") ? reply : upto == null ? beside(units) : {cursor, units};
    }});
    assert.deepEqual(asked, [["open", undefined], ["history", undefined]], "nothing is waited for");
    assert.equal(await loading, undefined);
    assert.deepEqual(session.units, units);
    assert.equal(session.complete, true);
    return asked.slice(2);
  };
  const again = [["history", 10]];
  assert.deepEqual(await visit(units => ({cursor, units})), []);
  // A record came between the two: it is told live as well.
  assert.deepEqual(await visit(units => ({cursor: {...cursor, seq: 11}, units: [...units, {seq: 11, events: []}]})), again);
  // A Romacs that has to be told where to end.
  assert.deepEqual(await visit(() => { throw Object.assign(new Error("upto"), {kind: "bad-params"}); }), again);
});

test("incomplete replay never seeds a history checkpoint", async () => {
  const recent = new Map();
  const client = {paged: async method => method.endsWith("open") ? reply :
    {cursor: {...cursor, seq: 9}, units: []}};
  await new Session("s", row).start(client, null, recent);
  assert.equal(recent.size, 0);
});

test("returning to older turns keeps the reading position and joins live events once", async () => {
  const recent = new Map();
  const client = {paged: async (method, params) => {
    if (method.endsWith("open")) return reply;
    const seq = params.upto;
    return {cursor: {...cursor, seq}, units: [{seq, events: []}], from: seq};
  }};
  const first = new Session("s", row);
  await first.start(client, null, recent);
  await first.earlier(client);
  first.notify("agents/event", {revision: 1, seq: 11, events: []});
  first.remember(recent, 320);
  const reopened = new Session("s", row);
  const asked = [];
  await reopened.start({paged: async (method, params) => {
    asked.push([method, params]);
    return {...reply, cursor: {...cursor, seq: 11}, units: []};
  }}, null, recent);
  assert.deepEqual(asked, [["agents/session.open", {id: "s"}], ["agents/session.history", {id: "s", after: 11}]]);
  assert.deepEqual(reopened.units.map(u => u.seq), [9, 10, 11]);
  assert.equal(recent.get("s").top, 320);
  assert.equal(reopened.from, 9);
  const fresh = new Session("s", row);
  await fresh.start(client, null, recent);
  assert.equal(fresh.resumed, false);
  assert.equal(recent.get("s").top, null);
});

test("a history Romacs stops short is asked on to where the live events begin", async () => {
  const ranges = [];
  const ends = [4, 6, 8, 10];   // nothing to show between 6 and 8
  const session = new Session("s", row);
  await session.start({paged: async (method, {id: _, ...range}) => {
    if (method.endsWith("open")) return reply;
    ranges.push(range);
    const seq = ends.shift();
    return {cursor: {...cursor, seq}, units: seq === 8 ? [] : [{seq, events: []}], from: range.after ? null : 3};
  }});
  session.notify("agents/event", {revision: 1, seq: 11, events: []});
  assert.deepEqual(ranges, [{turns: 3}, {upto: 10, after: 4}, {upto: 10, after: 6}, {upto: 10, after: 8}]);
  assert.deepEqual(session.units.map(u => u.seq), [4, 6, 10, 11]);
  assert.deepEqual([session.from, session.complete], [3, true]);
});

test("a history that gets no further is not asked for again", async () => {
  let asked = 0;
  const session = new Session("s", row);
  await session.start({paged: async method => {
    if (method.endsWith("open")) return reply;
    asked++;
    return {cursor: {...cursor, seq: 4}, units: [], from: null};
  }});
  assert.deepEqual([asked, session.complete], [2, false]);
});

test("a session drops what came before its own subscription", async () => {
  // The last notices of the subscription that fetched it ahead.
  const session = new Session("s", row);
  session.notify("agents/pending.added", {revision: 1, request: {handle: {id: "old"}}});
  await session.start({paged: async method => method.endsWith("open") ? reply : {cursor, units: []}});
  assert.equal(session.pending.size, 0);
  assert.equal(session.notify("agents/pending.added", {revision: 1, request: {handle: {id: "new"}}}), undefined);
  assert.deepEqual([...session.pending.keys()], ["new"]);
});

test("the histories kept are few, and one with a place in it outlasts those read to the end", () => {
  const recent = new Map();
  const keep = (id, top) => {
    const session = new Session(id, {id});
    session.checkpoint(recent, cursor, {units: [], complete: true}, top);
  };
  keep("place", 300);
  for (const id of "abcdefgh") keep(id, null);
  assert.deepEqual([...recent.keys()], ["place", ..."bcdefgh"]);
  for (const id of "ijklmnop") keep(id, 10);
  assert.equal(recent.size, 8);
  keep("fetched ahead", null);
  assert.deepEqual([...recent.keys()], [..."ijklmnop"]);
});
