// Pure subagent worker tracker, mirroring romacs-agent-ui.el and
// doc/agent-protocol.org's `workers` ({seq, running}) reconciliation.

const SUBAGENT_TOOLS = new Set(["Agent", "Task"]);
const END_STATES = new Set(["completed", "failed", "stopped"]);
const GONE_STATUSES = new Set(["asleep", "stopped"]);

export const createWorkers = () => new Map();

function toolTitle(input) {
  if (!input || typeof input !== "object") return null;
  return input.description || input.subagent_type || null;
}

function findWorker(workers, id, task) {
  if (id && workers.has(id)) return workers.get(id);
  if (!task) return null;
  for (const worker of workers.values()) {
    if (worker.task === task) return worker;
  }
  return null;
}

function setWorker(workers, id, next) {
  const out = new Map(workers);
  out.set(id, next);
  return out;
}

function endWorkers(workers, {next = false, gone = false}) {
  let changed = false;
  const out = new Map();
  for (const [id, worker] of workers) {
    const running = worker.state === "running";
    if (next && !running) { changed = true; continue; }
    if (!next && running && (gone || (!worker.task && !worker.background))) {
      out.set(id, {...worker, state: "stopped", task: null, inferred: false});
      changed = true;
      continue;
    }
    out.set(id, worker);
  }
  return changed ? out : workers;
}

function applyToolEvent(workers, event, seq) {
  if (event.state === "started") {
    const parent = event.parent && workers.get(event.parent);
    if (parent && parent.subagent && parent.state === "running" && event.name) {
      return setWorker(workers, parent.id, {...parent, activity: event.name});
    }
    if (!event.id || event.parent || workers.has(event.id) || !SUBAGENT_TOOLS.has(event.name)) {
      return workers;
    }
    return setWorker(workers, event.id, {
      id: event.id, task: null, title: toolTitle(event.input), activity: null,
      state: "running", subagent: true, background: false, since: seq ?? null, inferred: false,
    });
  }
  if (event.state === "completed" || event.state === "failed") {
    const worker = event.id && workers.get(event.id);
    if (worker && worker.subagent && worker.state === "running" && !worker.task && !worker.background) {
      return setWorker(workers, worker.id, {...worker, state: event.state, inferred: false});
    }
  }
  return workers;
}

function nextTaskWorker(base, old, event, seq) {
  const state = event.state;
  if (state === "started") {
    const running = Boolean(old && old.state === "running");
    return {
      ...base, state: "running", subagent: true,
      background: Boolean(event.background || base.background || event.task),
      task: event.task ?? base.task ?? null, title: base.title || event.title || null,
      activity: running ? base.activity : null, since: running ? base.since : (seq ?? null), inferred: false,
    };
  }
  if (state === "backgrounded") {
    return {...base, background: true, task: event.task ?? base.task ?? base.id};
  }
  if (state === "progress") {
    if (base.state !== "running") return null;
    return {...base, title: base.title || event.title || null, activity: event.activity ?? base.activity};
  }
  if (END_STATES.has(state) && (!old || old.state === "running" || old.inferred)) {
    return {...base, state, task: null, inferred: false};
  }
  return null;
}

function applyTaskEvent(workers, event, seq) {
  const old = findWorker(workers, event.id, event.task);
  const id = (old && old.id) || event.id || event.task;
  const subagent = Boolean(event.subagent || (old && old.subagent));
  if (!id || !subagent) return workers;
  if (!old && event.state !== "started" && !END_STATES.has(event.state)) return workers;
  const base = old || {
    id, task: event.task || null, title: event.title || null, activity: null,
    state: "running", subagent: true, background: Boolean(event.background || event.task),
    since: seq ?? null, inferred: false,
  };
  const next = nextTaskWorker(base, old, event, seq);
  return next ? setWorker(workers, id, next) : workers;
}

export function applyWorkerEvent(workers, event, seq = null) {
  if (!event || !event.type) return workers;
  switch (event.type) {
    case "tool": return applyToolEvent(workers, event, seq);
    case "task":
    case "task-end": return applyTaskEvent(workers, event, seq);
    case "input": return endWorkers(workers, {next: true});
    case "done": return endWorkers(workers, {gone: false});
    case "exit":
    case "run": return endWorkers(workers, {gone: true});
    case "status": return GONE_STATUSES.has(event.text) ? endWorkers(workers, {gone: true}) : workers;
    default: return workers;
  }
}

export function reconcileWorkers(workers, snapshot) {
  if (snapshot === null) return endWorkers(workers, {gone: true});
  if (!snapshot || typeof snapshot.seq !== "number" || !Array.isArray(snapshot.running)) return workers;
  const live = new Set(snapshot.running);
  let changed = false;
  const out = new Map(workers);

  for (const [id, worker] of out) {
    if (worker.state === "running" && !live.has(id) && (worker.since == null || worker.since <= snapshot.seq)) {
      out.set(id, {...worker, state: "cancelled", task: null, inferred: true});
      changed = true;
    }
  }
  for (const id of snapshot.running) {
    if (typeof id !== "string" || !id) continue;
    const existing = out.get(id);
    if (!existing) {
      out.set(id, {
        id, task: id, title: null, activity: null,
        state: "running", subagent: true, background: true, since: snapshot.seq, inferred: false,
      });
      changed = true;
    } else if (existing.inferred) {
      out.set(id, {...existing, state: "running", task: existing.task || id, inferred: false});
      changed = true;
    }
  }
  return changed ? out : workers;
}

export function runningWorkers(workers) {
  const result = [];
  for (const worker of workers.values()) {
    if (worker.subagent && worker.state === "running") {
      result.push({id: worker.id, title: worker.title || "Subagent", activity: worker.activity || "Working"});
    }
  }
  return result;
}
