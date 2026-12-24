import assert from "node:assert/strict";
import test from "node:test";
import {aboutOf, activityOf, ago, doingOf, plain, statusOf, timeOf} from "../web/entry.js";

const row = fields => ({id: "x", title: "Fix parser", key: "completed", harness: "claude", model: "opus-4", last_time: 900, ...fields});

test("an entry over shows its last words, one under way what it is after", () => {
  const said = {reply: "**Done.** See [the log](/tmp/log).", objective: "Parse % faster"};
  assert.equal(aboutOf(row(said)), "Done. See the log.");
  assert.equal(aboutOf(row({...said, key: "working"})), "Parse % faster");
  assert.equal(aboutOf(row({key: "failed", reply: "Out of memory"})), "Out of memory");
});

test("an entry always has something to say, and never its title twice", () => {
  assert.equal(aboutOf(row({objective: "Fix parser"})), "claude · opus-4");
  assert.equal(aboutOf({id: "x", key: "history"}), "History");
});

test("what needs you says so before anything else", () => {
  assert.equal(aboutOf(row({key: "approval", reply: "Old words", activity: "Bash"})), "Needs approval: Bash");
  assert.equal(statusOf(row({key: "waiting"}), 2), "2 threads need you · Waiting on its workers");
  assert.equal(aboutOf(row({key: "waiting", objective: "Ship"}), 1), "1 thread needs you · Waiting on its workers");
});

test("what goes on is a word or two, without a tool server's name", () => {
  const working = {key: "working"};
  assert.equal(doingOf(row({...working, activity: "mcp__romacs__romacs_task_read"})), "task read");
  assert.equal(activityOf(row({activity: "Inspecting tests"})), "Inspecting tests");
  assert.equal(doingOf(row(working)), "thinking");
  assert.equal(doingOf(row({key: "waiting"}), 1), "1 worker");
  assert.equal(doingOf(row({key: "completed", queued: 2})), "2 queued");
  assert.equal(doingOf(row({key: "limited"})), "limited");
  assert.equal(doingOf(row()), "");
});

test("time is a turn's length while it runs, else its age", () => {
  assert.equal(timeOf(row({key: "working", turn_start: 400, last_time: 999}), 1000), "10m");
  assert.equal(timeOf(row({turn_start: 400}), 1000), "1m");
  assert.equal(ago(null), "");
});

test("plain drops markdown and keeps the words", () => {
  assert.equal(plain("## A `b`\n- c"), "A b - c");
  assert.equal(plain(null), "");
});
