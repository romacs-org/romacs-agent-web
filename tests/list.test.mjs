import assert from "node:assert/strict";
import test from "node:test";
import {buildListView, indexRows, needsYou, projectLabels, projectOf, stateOf} from "../web/list.js";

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

const entries = view => view.items.filter(item => item.row);
const headings = view => view.items.filter(item => item.heading).map(({heading, count}) => [heading, count]);
const indexOf = rows => indexRows(new Map(rows.map(r => [r.id, r])));

test("projectOf normalizes home and trailing slashes", () => {
  assert.equal(projectOf({cwd: "/home/alice/proj/"}), "~/proj");
  assert.equal(projectOf({cwd: "/"}), "/");
  assert.equal(projectOf({cwd: null}), "~");
});

test("projectLabels uses basenames and disambiguates collisions", () => {
  const labels = projectLabels([
    row("a", {cwd: "/home/alice/rust/romacs"}),
    row("b", {cwd: "/home/alice/web/app"}),
    row("c", {cwd: "/home/alice/mobile/app"}),
  ]);
  assert.equal(labels.get("~/rust/romacs"), "romacs");
  assert.equal(labels.get("~/web/app"), "web/app");
  assert.equal(labels.get("~/mobile/app"), "mobile/app");
});

test("stateOf falls back cleanly on unknown keys", () => {
  assert.deepEqual(stateOf({key: "working"}), ["Working", "working"]);
  assert.deepEqual(stateOf({key: "custom", state: "Paused"}), ["Paused", "idle"]);
  assert.deepEqual(stateOf({}), ["Idle", "idle"]);
});

test("a worktree is its project's", () => {
  const labels = projectLabels(["rust/romacs", "Worktrees/romacs/fix-1", "Worktrees/romacs", "web/app/.claude/worktrees/x", "web/app"]
    .map(cwd => ({cwd: "/home/alice/" + cwd})));
  assert.deepEqual([...labels.values()], ["romacs", "romacs", "romacs", "app", "app"]);
});

test("the inbox puts what needs you first, the most urgent on top, then pins, work under way and the rest", () => {
  const rows = indexOf([
    row("old", {last_time: 10}),
    row("ended", {key: "completed", last_time: 90}),
    row("ended-first", {key: "completed", last_time: 80}),
    row("read", {key: "completed", last_time: 95}),
    row("failed", {key: "failed", last_time: 1}),
    row("approval", {key: "approval", last_time: 2}),
    row("pinned", {last_time: 3}),
    row("busy", {key: "working", last_time: 5}),
    row("settled", {key: "settled", last_time: 500}),
  ]);
  const isUnread = r => r.id.startsWith("ended");
  const view = buildListView(rows, {isUnread, isPinned: (_, id) => id === "pinned"});
  assert.deepEqual(view.items.map(item => item.heading || item.id), [
    "Needs you", "approval", "failed", "ended", "ended-first", "Pinned", "pinned", "Working", "busy", "Done", "read", "old",
  ]);
  assert.deepEqual(headings(view)[0], ["Needs you", 4]);
  assert.equal(view.needs, 4);
  assert.equal(view.settledCount, 1);
  assert.deepEqual(view.finished.map(r => r.id), ["read", "old"]);
});

test("one project can be shown alone, and each says how many of it need you", () => {
  const rows = indexOf([
    row("a", {key: "completed", cwd: "/home/alice/app"}), row("b", {key: "working", cwd: "/home/alice/Worktrees/app"}),
    row("c", {key: "question", cwd: "/home/alice/mail"}), row("d", {cwd: "/home/alice/mail"}),
  ]);
  const isUnread = r => r.id === "a";
  const view = buildListView(rows, {isUnread, only: "app"});
  assert.deepEqual(entries(view).map(item => item.id), ["a", "b"]);
  assert.deepEqual(view.projects, [{name: "app", needs: 1}, {name: "mail", needs: 1}]);
  assert.deepEqual([view.project, view.needs], ["app", 2]);
  assert.equal(buildListView(rows, {only: "gone"}).project, null);
});

test("what is done with can be shown alone, of one project too", () => {
  const rows = indexOf([
    row("a", {cwd: "/home/alice/app"}), row("b", {key: "working", cwd: "/home/alice/app"}),
    row("c", {key: "question", cwd: "/home/alice/mail"}), row("d", {cwd: "/home/alice/mail"}), row("e", {key: "failed", cwd: "/home/alice/web"}),
  ]);
  const view = buildListView(rows, {done: true});
  assert.deepEqual(headings(view), [["Done", 2]]);
  assert.deepEqual(entries(view).map(item => item.id).sort(), ["a", "d"]);
  assert.deepEqual([view.needs, view.projects.length], [2, 3], "it still says what waits elsewhere");
  assert.deepEqual(entries(buildListView(rows, {done: true, only: "mail"})).map(item => item.id), ["d"]);
  assert.deepEqual(buildListView(rows, {done: true, only: "web"}).items, []);
  // A search and the settled ones are lists of their own.
  assert.deepEqual(entries(buildListView(rows, {done: true, query: "mail"})).length, 2);
});

test("an inbox that needs nothing of you says so", () => {
  assert.deepEqual(headings(buildListView(indexOf([row("a")]))), [["Nothing needs you", 0], ["Done", 1]]);
  assert.deepEqual(headings(buildListView(indexOf([row("a")]), {whole: false})), [["Catching up…", 0], ["Done", 1]]);
  assert.deepEqual(buildListView(indexOf([])).items, []);
});

test("what needs you next is the most urgent, a thread that asks one itself", () => {
  const rows = [
    row("root", {key: "waiting"}), row("kid", {parent: "root", key: "question"}), row("dead", {parent: "root", key: "failed"}),
    row("ended", {key: "completed"}), row("failed", {key: "failed"}), row("put-away", {key: "settled"}), row("busy", {key: "working"}),
  ];
  assert.deepEqual(needsYou(rows, r => r.id === "ended").map(r => r.id), ["kid", "failed", "ended"]);
});

test("in Settled a parent shows as itself, whatever is live below it", () => {
  const rows = indexOf([row("parent", {key: "settled"}), row("live", {parent: "parent", key: "limited"}), row("done", {parent: "parent", key: "completed"})]);
  const [item] = entries(buildListView(rows, {settledView: true}));
  assert.deepEqual([item.context, item.unfolded, item.kidCount], [false, false, 1]);
  assert.deepEqual(entries(buildListView(rows)).map(entry => entry.id), ["parent", "live"]);
});

test("a session at work keeps its place while it writes", () => {
  const order = times => entries(buildListView(indexOf([
    row("first", {key: "working", turn_start: 20, last_time: times[0]}),
    row("second", {key: "working", turn_start: 10, last_time: times[1]}),
  ]))).map(item => item.id);
  assert.deepEqual(order([21, 99]), ["first", "second"]);
  assert.deepEqual(order([99, 21]), ["first", "second"]);
});

test("queued and limited sessions are under way, not finished", () => {
  const view = buildListView(indexOf([row("q", {key: "queued"}), row("l", {key: "limited"})]));
  assert.deepEqual(headings(view).at(-1), ["Working", 2]);
  assert.deepEqual(view.finished, []);
  assert.deepEqual(stateOf({key: "limited"}), ["At its usage limit", "limited"]);
});

test("unread sessions are counted, and no sweep settles them", () => {
  const view = buildListView(indexOf([row("news", {key: "completed"}), row("read")]), {isUnread: r => r.id === "news"});
  assert.equal(view.needs, 1);
  assert.deepEqual(view.finished.map(r => r.id), ["read"]);
});

test("settled parent hides finished children and never promotes them to top level", () => {
  const rows = indexOf([
    row("parent", {cwd: "/home/alice/root", key: "settled", settled_seq: -1}),
    row("done-kid", {cwd: "/home/alice/child-wt", parent: "parent", key: "completed"}),
    row("idle-kid", {cwd: "/home/alice/child-wt", parent: "parent", key: "idle"}),
    row("failed-kid", {cwd: "/home/alice/child-wt", parent: "parent", key: "failed"}),
    row("orphan", {cwd: "/home/alice/root", parent: "missing-parent", key: "completed"}),
  ]);
  const view = buildListView(rows);
  assert.equal(view.items.length, 0);
  assert.equal(view.settledCount, 1);
  assert.deepEqual(view.finished, []);
});

test("settled parent with live descendant shows as context with live child nested, not promoted", () => {
  const rows = indexOf([
    row("parent", {cwd: "/home/alice/root", key: "settled", settled_seq: -1}),
    row("done-kid", {cwd: "/home/alice/child-wt", parent: "parent", key: "completed"}),
    row("live-kid", {cwd: "/home/alice/child-wt", parent: "parent", key: "working"}),
  ]);
  const view = buildListView(rows);
  assert.deepEqual(
    entries(view).map(({row: r, depth, context, projectLabel}) => ({id: r.id, depth, context, projectLabel})),
    [
      {id: "parent", depth: 0, context: true, projectLabel: "root"},
      {id: "live-kid", depth: 1, context: false, projectLabel: "child-wt"},
    ],
  );
  assert.deepEqual(view.finished, []);
});

test("workers stay folded under their root, those over are left out, and none is swept", () => {
  const rows = indexOf([
    row("root", {key: "completed", last_time: 200}),
    row("busy", {parent: "root", key: "working"}),
    row("done", {parent: "root", key: "completed"}),
    row("put-away", {parent: "root", key: "settled", settled_seq: -1}),
    row("over", {key: "completed"}), row("over-kid", {parent: "over", key: "completed"}),
  ]);
  const shape = view => entries(view).map(({id, depth, kidCount}) => [id, depth, kidCount]);
  const folded = buildListView(rows);
  assert.deepEqual(shape(folded), [["root", 0, 1], ["over", 0, 0]]);
  assert.equal(folded.settledCount, 0);
  assert.deepEqual(folded.finished.map(r => r.id), ["over"]);
  assert.deepEqual(shape(buildListView(rows, {isOpen: r => r.id === "root"})), [["root", 0, 1], ["busy", 1, 0], ["over", 0, 0]]);
  assert.equal(buildListView(rows, {settledView: true}).items.length, 0);
});

test("search finds active and settled root sessions, skips children, and clears finished sweep", () => {
  const rows = indexOf([
    row("a", {title: "Alpha", key: "settled"}),
    row("b", {title: "Beta", key: "idle"}),
    row("c", {title: "Alpha worker", parent: "b", key: "completed"}),
  ]);
  const view = buildListView(rows, {query: "alpha"});
  assert.deepEqual(entries(view).map(item => item.row.id), ["a"]);
  assert.deepEqual(view.finished, []);
});

test("cyclic parent pointers do not hang or overflow", () => {
  const rows = indexOf([
    row("a", {parent: "b"}),
    row("b", {parent: "a"}),
  ]);
  const view = buildListView(rows);
  assert.equal(view.settledCount, 0);
});

test("a thread's question reaches the root's rank, the tally and the finished sweep", () => {
  const rows = indexOf([
    row("busy", {key: "working", last_time: 900}),
    row("root", {key: "completed", last_time: 1}),
    row("kid", {parent: "root", key: "completed"}),
    row("grandkid", {parent: "kid", key: "question"}),
    row("done", {key: "completed", last_time: 2}),
  ]);
  const view = buildListView(rows);
  assert.deepEqual(entries(view).map(({row: r, asking}) => [r.id, asking]), [["root", 1], ["kid", 1], ["grandkid", 0], ["busy", 0], ["done", 0]]);
  assert.deepEqual(headings(view)[0], ["Needs you", 1]);
  assert.deepEqual(view.finished.map(r => r.id), ["done"]);
});

test("a cut list counts every match and says how many are not shown", () => {
  const rows = indexOf(Array.from({length: 7}, (_, i) => row(`w${i}`, {key: "working"})));
  const view = buildListView(rows, {limit: 5});
  assert.equal(entries(view).length, 5);
  assert.equal(view.more, 2);
  assert.equal(view.activeCount, 7);
  assert.deepEqual(headings(view).at(-1), ["Working", 7]);
});

test("a search matches every word, in any order, against title, project, provider and model", () => {
  const index = indexOf([
    row("a", {title: "Fix board search", cwd: "/home/alice/web/server", provider: "claude", model: "opus-4"}),
    row("b", {title: "Fix relay", cwd: "/home/alice/web/server", provider: "codex", model: "gpt-5"}),
    row("sess-9", {title: null, cwd: null}),
  ]);
  const found = query => buildListView(index, {query}).items.map(item => item.row.id).sort();
  assert.deepEqual(found("search  FIX"), ["a"]);
  assert.deepEqual(found("server fix"), ["a", "b"]);
  assert.deepEqual(found("codex server"), ["b"]);
  assert.deepEqual(found("opus"), ["a"]);
  assert.deepEqual(found("search relay"), []);
  assert.deepEqual(found("sess-9"), ["sess-9"]);
});
