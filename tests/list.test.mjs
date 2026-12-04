import assert from "node:assert/strict";
import test from "node:test";
import {buildListView, projectOf, stateOf} from "../web/list.js";

const row = (id, overrides = {}) => ({
  id,
  title: `Session ${id}`,
  cwd: "/home/alice/proj",
  parent: null,
  key: "idle",
  state: "idle",
  last_time: 100,
  settled_seq: null,
  ...overrides,
});

const mapOf = rows => new Map(rows.map(r => [r.id, r]));

test("projectOf normalizes home and trailing slashes", () => {
  assert.equal(projectOf({cwd: "/home/alice/proj/"}), "~/proj");
  assert.equal(projectOf({cwd: "/"}), "/");
  assert.equal(projectOf({cwd: null}), "~");
});

test("stateOf falls back cleanly on unknown keys", () => {
  assert.deepEqual(stateOf({key: "working"}), ["Working", "working"]);
  assert.deepEqual(stateOf({key: "custom", state: "Paused"}), ["Paused", "idle"]);
  assert.deepEqual(stateOf({}), ["Idle", "idle"]);
});

test("buildListView groups by project, orders by urgency and recency, and collects finished", () => {
  const rows = mapOf([
    row("idle-old", {last_time: 10}),
    row("working", {key: "working", last_time: 5}),
    row("approval", {key: "approval", last_time: 1}),
    row("settled", {key: "settled", last_time: 500}),
  ]);
  const view = buildListView(rows);
  assert.equal(view.settledCount, 1);
  assert.equal(view.projects.length, 1);
  assert.deepEqual(
    view.projects[0].items.map(item => item.row.id),
    ["approval", "working", "idle-old"],
  );
  assert.deepEqual(view.finished.map(r => r.id), ["idle-old"]);
});

test("hidden settled parent promotes active children under parent project", () => {
  const rows = mapOf([
    row("parent", {cwd: "/home/alice/root", key: "settled", settled_seq: -1}),
    row("child", {cwd: "/home/alice/child-wt", parent: "parent", key: "working"}),
  ]);
  const view = buildListView(rows);
  assert.equal(view.projects.length, 1);
  assert.equal(view.projects[0].project, "~/root");
  assert.deepEqual(view.projects[0].items.map(item => item.row.id), ["child"]);
});

test("search finds settled and nested rows and clears finished sweep", () => {
  const rows = mapOf([
    row("a", {title: "Alpha", key: "settled"}),
    row("b", {title: "Beta", key: "idle"}),
  ]);
  const view = buildListView(rows, {query: "alpha"});
  assert.deepEqual(view.projects[0].items.map(item => item.row.id), ["a"]);
  assert.deepEqual(view.finished, []);
});

test("cyclic parent pointers do not hang or overflow", () => {
  const rows = mapOf([
    row("a", {parent: "b"}),
    row("b", {parent: "a"}),
  ]);
  const view = buildListView(rows);
  assert.equal(view.settledCount, 0);
});
