import assert from "node:assert/strict";
import test from "node:test";
import {applyWorkerEvent, createWorkers, reconcileWorkers, runningWorkers} from "../web/workers.js";

function replay(events, initial = createWorkers()) {
  let state = initial;
  for (const [seq, event] of events) state = applyWorkerEvent(state, event, seq);
  return state;
}

test("tracks standalone Codex subagents through start, progress, completion, and follow-up resume", () => {
  let state = replay([
    [10, {type: "task", id: "t-1", task: "t-1", state: "started", subagent: true, background: true, title: "workspace_review"}],
    [11, {type: "task", id: "t-1", task: "t-1", state: "progress", subagent: true, activity: "Writing a reply"}],
  ]);
  assert.deepEqual(runningWorkers(state), [
    {id: "t-1", title: "workspace_review", activity: "Writing a reply"},
  ]);

  // Turn completion leaves background subagent running.
  state = applyWorkerEvent(state, {type: "done"}, 12);
  assert.equal(runningWorkers(state).length, 1);

  // Explicit completion clears it.
  state = applyWorkerEvent(state, {type: "task", id: "t-1", task: "t-1", state: "completed", subagent: true}, 13);
  assert.deepEqual(runningWorkers(state), []);

  // Follow-up wake revives the subagent and updates its activity.
  state = replay([
    [14, {type: "task", id: "t-1", task: "t-1", state: "started", subagent: true, background: true, title: "workspace_review"}],
    [15, {type: "task", id: "t-1", task: "t-1", state: "progress", subagent: true, activity: "Message sent"}],
  ], state);
  assert.deepEqual(runningWorkers(state), [
    {id: "t-1", title: "workspace_review", activity: "Message sent"},
  ]);
});

test("tracks tool-backed Claude subagents, nested tool progress, foreground done, and backgrounded tasks", () => {
  let state = replay([
    [1, {type: "tool", id: "call-1", state: "started", name: "Agent", input: {description: "Audit keys"}}],
    [2, {type: "tool", id: "nested-1", parent: "call-1", state: "started", name: "Read"}],
  ]);
  assert.deepEqual(runningWorkers(state), [
    {id: "call-1", title: "Audit keys", activity: "Read"},
  ]);

  // Foreground tool ends on done.
  state = applyWorkerEvent(state, {type: "done"}, 3);
  assert.deepEqual(runningWorkers(state), []);

  // Backgrounded tool survives tool completion and done until task completes.
  state = replay([
    [4, {type: "tool", id: "call-2", state: "started", name: "Task", input: {subagent_type: "research"}}],
    [5, {type: "task", id: "call-2", task: "bg-2", state: "backgrounded"}],
    [6, {type: "tool", id: "call-2", state: "completed"}],
    [7, {type: "done"}],
  ]);
  assert.deepEqual(runningWorkers(state), [
    {id: "call-2", title: "research", activity: "Working"},
  ]);

  state = applyWorkerEvent(state, {type: "task", task: "bg-2", state: "completed"}, 8);
  assert.deepEqual(runningWorkers(state), []);
});

test("clears background subagents when harness sleeps, stops, or exits", () => {
  for (const event of [{type: "status", text: "asleep"}, {type: "status", text: "stopped"}, {type: "exit", status: 0}]) {
    let state = applyWorkerEvent(createWorkers(), {
      type: "task", id: "t-1", task: "t-1", state: "started", subagent: true, background: true, title: "audit",
    }, 10);
    state = applyWorkerEvent(state, event, 11);
    assert.deepEqual(runningWorkers(state), []);
  }
});

test("reconcileWorkers prunes stale workers at or before snapshot seq and keeps newer ones", () => {
  const state = replay([
    [-50, {type: "task", id: "stale-history", task: "stale-history", state: "started", subagent: true, background: true, title: "old"}],
    [100, {type: "task", id: "stale-live", task: "stale-live", state: "started", subagent: true, background: true, title: "gone"}],
    [105, {type: "task", id: "brand-new", task: "brand-new", state: "started", subagent: true, background: true, title: "fresh"}],
  ]);
  const reconciled = reconcileWorkers(state, {seq: 100, running: []});
  assert.deepEqual(runningWorkers(reconciled), [
    {id: "brand-new", title: "fresh", activity: "Working"},
  ]);
});

test("reconcileWorkers surfaces running workers that started before loaded history and updates them on progress", () => {
  let state = reconcileWorkers(createWorkers(), {seq: 200, running: ["predates-history"]});
  assert.deepEqual(runningWorkers(state), [
    {id: "predates-history", title: "Subagent", activity: "Working"},
  ]);

  state = applyWorkerEvent(state, {
    type: "task", id: "predates-history", task: "predates-history", state: "progress", subagent: true, title: "reviewer", activity: "Bash",
  }, 201);
  assert.deepEqual(runningWorkers(state), [
    {id: "predates-history", title: "reviewer", activity: "Bash"},
  ]);

  state = reconcileWorkers(state, {seq: 205, running: []});
  assert.deepEqual(runningWorkers(state), []);
});

test("reconcileWorkers clears running workers when an unloaded row reports workers: null", () => {
  const state = applyWorkerEvent(createWorkers(), {
    type: "task", id: "t-1", task: "t-1", state: "started", subagent: true, background: true, title: "audit",
  }, -10);
  assert.deepEqual(runningWorkers(reconcileWorkers(state, null)), []);
  assert.equal(runningWorkers(reconcileWorkers(state, undefined)).length, 1);
});
