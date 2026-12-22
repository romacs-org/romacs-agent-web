import {el} from "./dom.js";
import {watchWorkflows} from "./workflows.js";
import {isLive, stateOf} from "./list.js";

function worker({kind, title, activity, action, urgent}) {
  const node = el(action ? "button" : "div", "worker " + kind);
  node.append(el("span", urgent ? "slot you" : "slot working", urgent ? "◆" : "●"));
  if (kind === "thread") node.append(el("span", "icon-romacs", "◈"));
  node.append(el("span", "name", title), el("span", "doing", activity));
  node.title = title + " · " + activity;
  if (action) node.onclick = action;
  return node;
}

function section(label, items, folded, key) {
  const shut = folded.has(key);
  const head = el("button", "activity-head", label + (shut ? " ▸" : " ▾"));
  head.setAttribute("aria-expanded", String(!shut));
  head.onclick = () => {
    if (folded.has(key)) folded.delete(key); else folded.add(key);
    const closed = folded.has(key);
    head.textContent = label + (closed ? " ▸" : " ▾");
    head.setAttribute("aria-expanded", String(!closed));
    for (const item of items) item.hidden = closed;
  };
  for (const item of items) item.hidden = shut;
  return [head, ...items];
}

// A workflow start without a result is outstanding, even if its parent is idle.
// Show the age of the last observation rather than claiming the process is alive.
function workflowNodes(runs, folded) {
  return runs.flatMap(run => {
    const label = `Workflow · ${run.workers.length} pending · ${run.finished}/${run.total} finished`;
    if (!run.workers.length) return [el("div", "activity-head", label)];
    const items = run.workers.map(w => worker({
      kind: "workflow", title: w.title,
      activity: [w.phase, w.activity, w.updated].filter(Boolean).join(" · ") || "Pending",
    }));
    return section(label, items, folded, run.id);
  });
}

export function activityPanel(root, {visit, jump, ago, onCount}) {
  const folded = new Set();
  const native = el("div", "native");
  const workflows = el("div", "workflows");
  const toggle = el("button", "activity-toggle");
  toggle.setAttribute("aria-expanded", "false");
  toggle.onclick = () => toggle.setAttribute("aria-expanded", String(toggle.getAttribute("aria-expanded") !== "true"));
  root.replaceChildren(toggle, native, workflows);
  let threadCount = 0, agentCount = 0, runCount = 0;
  function summarize() {
    const counts = [[threadCount, "thread"], [agentCount, "agent"], [runCount, "workflow"]];
    toggle.textContent = counts.filter(([n]) => n)
      .map(([n, name]) => n + " " + name + (n === 1 ? "" : "s")).join(" · ") || "Activity";
  }
  let last = "", drawn = "";
  const watch = watchWorkflows(runs => {
    const groups = runs?.map(run => ({
      ...run, workers: run.workers.map(w => ({...w, updated: ago(w.updated)})),
    }));
    const key = JSON.stringify(groups);
    if (last === key) return;
    last = key;
    runCount = groups?.length || 0;
    summarize();
    onCount(groups?.reduce((count, run) => count + run.workers.length, 0) || 0);
    if (groups) workflows.replaceChildren(...workflowNodes(groups, folded));
    else workflows.replaceChildren(el("div", "activity-head", "Workflow data unavailable"));
  });

  return function render(session, rows) {
    watch(session?.row?.harness === "claude" ? session.id : null);
    const threads = session ? [...rows.values()].filter(r => r.parent === session.id && isLive(r)) : [];
    const agents = session?.running || [];
    // Most notifications change nothing here. Rebuilding anyway would drop
    // the focus, or the tap, a worker has.
    const key = JSON.stringify([
      threads.map(row => [row.id, row.title, row.activity, row.key, row.state]),
      agents.map(agent => [agent, Boolean(jump(agent.id))]),
    ]);
    if (session && key === drawn) return;
    drawn = key;
    threadCount = threads.length;
    agentCount = agents.length;
    summarize();
    if (!session) toggle.setAttribute("aria-expanded", "false");
    const nodes = [];
    if (threads.length) nodes.push(...section(`Threads (${threads.length})`, threads.map(row => worker({
      kind: "thread", title: row.title || "Delegated thread", activity: row.activity || stateOf(row)[0],
      urgent: stateOf(row)[1] === "you", action: () => visit(row.id),
    })), folded, "threads"));
    if (agents.length) nodes.push(...section(`Subagents (${agents.length})`, agents.map(agent => worker({
      ...agent, kind: "subagent", action: jump(agent.id) && (() => jump(agent.id)?.()),
    })), folded, "subagents"));
    native.replaceChildren(...nodes);
  };
}
