import assert from "node:assert/strict";
import test from "node:test";
import {makeWarm} from "../web/warm.js";

const row = (id, more) => ({id, done_seq: 5, key: "completed", pending: 0, ...more});
const settle = () => new Promise(resolve => setImmediate(resolve));

function rig({fail = false, current = () => null} = {}) {
  const calls = [], recent = new Map(), closes = [];
  const cursor = {seq: 5, epoch: "e", adapter: 1};
  const client = {
    paged: async (method, {id}) => {
      calls.push(`${method.split(".").pop()} ${id}`);
      if (fail) throw new Error("no");
      return method.endsWith("open") ? {cursor, row: row(id), revision: 0} : {cursor, units: [{seq: 5, events: []}]};
    },
    request: (method, {id}) => new Promise(resolve => {
      calls.push(`close ${id}`);
      closes.push(resolve);
    }),
  };
  return {calls, recent, closes, warm: makeWarm({client, recent, current})};
}

test("sessions are read one at a time, and each is done with once its close is answered", async () => {
  const {calls, recent, closes, warm} = rig();
  warm.want([row("a"), row("b")]);
  assert.deepEqual(calls, ["open a"]);
  await settle();
  assert.deepEqual(calls, ["open a", "history a", "close a", "open b", "history b", "close b"]);
  assert.deepEqual([...recent.keys()], ["a", "b"]);
  let done = false;
  warm.fetching("a").then(() => { done = true; });
  await settle();
  assert.equal(done, false);
  closes.shift()();
  await settle();
  assert.equal(done, true);
  assert.equal(warm.fetching("a"), undefined);
  assert.ok(warm.fetching("b"));
});

test("a session is fetched again only once it has changed, or on another connection", async () => {
  const {calls, closes, warm} = rig();
  const go = async (...rows) => { calls.length = 0; warm.want(rows); await settle(); closes.shift()?.(); await settle(); return calls.length; };
  assert.equal(await go(row("a")), 3);
  assert.equal(await go(row("a")), 0);
  assert.equal(await go(row("a", {key: "working"})), 0);
  assert.equal(await go(row("a", {key: "approval", pending: 1})), 2);   // what it has is still good
  assert.equal(await go(row("a", {done_seq: 6})), 2);
  assert.equal(await go(row("a", {done_seq: 6})), 0);
  warm.forget();
  assert.equal(await go(row("a", {done_seq: 6})), 2);
});

test("the open session is left alone, and a failure is not asked again", async () => {
  const mine = rig({current: () => "a"});
  mine.warm.want([row("a")]);
  await settle();
  assert.deepEqual(mine.calls, []);
  const failing = rig({fail: true});
  failing.warm.want([row("a")]);
  await settle();
  failing.closes.shift()();
  await settle();
  failing.warm.want([row("a")]);
  await settle();
  assert.deepEqual(failing.calls, ["open a", "close a"]);
  assert.equal(failing.recent.size, 0);
});
