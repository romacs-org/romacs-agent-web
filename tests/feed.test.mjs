import assert from "node:assert/strict";
import test from "node:test";
import {makeFeed} from "../web/feed.js";

const row = (id, extra) => ({id, title: id, cwd: "/p", key: "completed", ...extra});
const tick = () => new Promise(resolve => setImmediate(resolve));
const ids = feed => [...feed.rows.keys()].sort().join();

// A feed whose service answers when told: `asks' holds each read.
function make(board, inbox) {
  const asks = [], heard = [];
  const client = {paged: (method, params, keys, onFirst) => new Promise((resolve, reject) => asks.push({params, onFirst, resolve, reject}))};
  const on = Object.fromEntries(["whole", "changed", "draw", "drawSoon"].map(name => [name, () => heard.push(name)]));
  return {asks, heard, feed: makeFeed(client, on, {cached: key => Promise.resolve(key === "board" ? board : inbox), save() {}})};
}

test("saved sessions show before Romacs answers, and only news is asked for", async () => {
  const {feed, asks, heard} = make({generation: "g", revision: 7, rows: [row("a"), row("b")]});
  await tick();
  assert.equal(ids(feed), "a,b");
  assert.ok(heard.includes("draw") && !heard.includes("whole"));
  assert.equal(await feed.welcome("g"), false);
  feed.watch();
  assert.deepEqual(asks[0].params, {since: 7, generation: "g"});
  asks[0].resolve({revision: 8, rows: [row("c")], removed: ["a"]});
  await tick();
  assert.equal(ids(feed), "b,c");
  assert.ok(feed.current && heard.includes("whole"));
});

test("the saved inbox shows while the thousands settled are read", async () => {
  let give;
  const {feed} = make(new Promise(resolve => give = resolve), {rows: [row("a"), row("gone since")]});
  await tick();
  assert.equal(ids(feed), "a,gone since");
  give({generation: "g", revision: 7, rows: [row("a"), row("old", {key: "settled", cwd: "/q/p"})]});
  assert.equal(await feed.welcome("g"), false);
  assert.equal(ids(feed), "a,old");
  assert.deepEqual([...feed.index().labels.values()].sort(), ["p", "q/p"]);
});

test("another service's sessions show until its successor's replace them", async () => {
  const {feed, asks} = make({generation: "old", revision: 7, rows: [row("a"), row("gone")]});
  assert.equal(await feed.welcome("new"), true);
  feed.watch();
  assert.deepEqual(asks[0].params, {});
  asks[0].onFirst({rows: [row("b")], removed: []});
  assert.equal(ids(feed), "a,b,gone");
  assert.equal(feed.current, false);
  asks[0].resolve({revision: 1, reset: true, rows: [row("b"), row("a")], removed: []});
  await tick();
  assert.equal(ids(feed), "a,b");
  assert.equal(feed.current, true);
});

test("the first page shows, and a change that came with it is applied after the rest", async () => {
  const {feed, asks, heard} = make(null);
  await feed.welcome("g");
  feed.watch();
  asks[0].onFirst({rows: [row("a")], removed: []});
  assert.equal(ids(feed), "a");
  assert.notEqual(feed.status, "ready");
  feed.notify({revision: 4, rows: [row("a", {title: "newer"})], removed: []});
  assert.equal(feed.rows.get("a").title, "a");
  asks[0].resolve({revision: 3, reset: true, rows: [row("a"), row("b")], removed: []});
  await tick();
  assert.equal(feed.rows.get("a").title, "newer");
  assert.equal(heard.filter(name => name === "whole").length, 1);
});

test("a missed change is read again, and a lost connection is no error", async () => {
  const {feed, asks} = make(null);
  await feed.welcome("g");
  feed.watch();
  asks[0].resolve({revision: 3, rows: [row("a")], removed: []});
  await tick();
  feed.notify({revision: 5, rows: [row("b")], removed: []});
  assert.deepEqual(asks[1].params, {since: 3, generation: "g"});
  asks[1].reject(Object.assign(new Error("disconnected"), {kind: "disconnected"}));
  await tick();
  assert.equal(feed.error, null);
  assert.equal(feed.current, false, "until the next welcome, a change may be missing");
  feed.watch();
  asks[2].reject(new Error("Store unreadable"));
  await tick();
  assert.deepEqual([feed.status, feed.error], ["error", "Store unreadable"]);
});
