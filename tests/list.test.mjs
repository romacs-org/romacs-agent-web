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

test("settled parent hides finished children and never promotes them to top level", () => {
  const rows = mapOf([
    row("parent", {cwd: "/home/alice/root", key: "settled", settled_seq: -1}),
    row("done-kid", {cwd: "/home/alice/child-wt", parent: "parent", key: "completed"}),
    row("idle-kid", {cwd: "/home/alice/child-wt", parent: "parent", key: "idle"}),
    row("failed-kid", {cwd: "/home/alice/child-wt", parent: "parent", key: "failed"}),
    row("orphan", {cwd: "/home/alice/root", parent: "missing-parent", key: "completed"}),
  ]);
  const view = buildListView(rows);
  assert.equal(view.projects.length, 0);
  assert.equal(view.settledCount, 1);
  assert.deepEqual(view.finished, []);
});

test("settled parent with live descendant shows as context with live child nested, not promoted", () => {
  const rows = mapOf([
    row("parent", {cwd: "/home/alice/root", key: "settled", settled_seq: -1}),
    row("done-kid", {cwd: "/home/alice/child-wt", parent: "parent", key: "completed"}),
    row("live-kid", {cwd: "/home/alice/child-wt", parent: "parent", key: "working"}),
  ]);
  const view = buildListView(rows);
  assert.equal(view.projects.length, 1);
  assert.equal(view.projects[0].project, "~/root");
  assert.deepEqual(
    view.projects[0].items.map(({row: r, depth, context}) => ({id: r.id, depth, context})),
    [
      {id: "parent", depth: 0, context: true},
      {id: "live-kid", depth: 1, context: false},
    ],
  );
  assert.deepEqual(view.finished, []);
});

test("children stay folded under their root and are excluded from finished sweep and settled count", () => {
  const rows = mapOf([
    row("root", {key: "completed", last_time: 200}),
    row("child-done", {parent: "root", key: "completed", last_time: 150}),
    row("child-settled", {parent: "root", key: "settled", settled_seq: -1, last_time: 100}),
  ]);
  const active = buildListView(rows);
  assert.equal(active.settledCount, 0);
  assert.deepEqual(active.projects[0].items.map(i => ({id: i.row.id, depth: i.depth, kidCount: i.kidCount})), [
    {id: "root", depth: 0, kidCount: 2},
  ]);
  assert.deepEqual(active.finished.map(r => r.id), ["root"]);

  const unfolded = buildListView(rows, {isOpen: r => r.id === "root"});
  assert.deepEqual(
    unfolded.projects[0].items.map(i => ({id: i.row.id, depth: i.depth})),
    [
      {id: "root", depth: 0},
      {id: "child-done", depth: 1},
      {id: "child-settled", depth: 1},
    ],
  );

  const settled = buildListView(rows, {settledView: true});
  assert.equal(settled.projects.length, 0);
});

test("search finds active and settled root sessions, skips children, and clears finished sweep", () => {
  const rows = mapOf([
    row("a", {title: "Alpha", key: "settled"}),
    row("b", {title: "Beta", key: "idle"}),
    row("c", {title: "Alpha worker", parent: "b", key: "completed"}),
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
