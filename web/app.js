// The phone client: the session list and one followed session, mirrored from
// the Romacs agents service (doc/agent-protocol.org) as its own client model
// (romacs-agent-client.el) mirrors it.

import {connect, uuid} from "./protocol.js";
import {Chat} from "./chat.js";
import {toolRow} from "./rows.js";
import {loadProviders, modelLabel, fillProviders, fillModels, fillEfforts, linkPickers} from "./models.js";

const $ = id => document.getElementById(id);
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

/* Session states, as the Romacs board says them (romacs-agent-ui.el). */
const STATES = {
  approval: ["Needs approval", "you"], question: ["Asks you", "you"], failed: ["Failed", "failed"],
  working: ["Working", "working"], waiting: ["Waiting on its workers", "working"], watching: ["Waiting on job", "working"],
  completed: ["Completed", "done"], idle: ["Idle", "idle"], detached: ["Detached", "idle"],
  unstarted: ["Never started", "failed"], ended: ["Ended", "idle"], history: ["History", "idle"], settled: ["Settled", "idle"],
};
const URGENT = {you: 0, failed: 1, working: 2};
const stateOf = row => STATES[row.key] || [row.state || "Idle", "idle"];
const kindOf = row => stateOf(row)[1];

function ago(t) {
  if (!t) return "";
  const s = Math.max(0, Date.now() / 1000 - t);
  if (s < 60) return "now";
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  if (s < 7 * 86400) return `${Math.floor(s / 86400)}d`;
  return new Date(t * 1000).toLocaleDateString([], {month: "short", day: "numeric"});
}

function dot(row) {
  const node = el("span", "dot");
  node.dataset.kind = kindOf(row);
  return node;
}

/* State */
const rows = new Map();          // id -> row
const expanded = new Set();      // parents whose children show
let list = {revision: null, generation: null};
let open = null;                 // the followed session
let generation = 0;              // raised by each follow, so a stale reply is dropped
let query = "";
const chat = new Chat($("events"));

const client = connect({onWelcome: welcome, onNotify: notify, onState: connectionState});

function connectionState(state) {
  document.body.dataset.connection = state;
  $("connection").textContent = {connecting: "Connecting to Romacs…", closed: "Reconnecting…", failed: "Romacs refused the connection"}[state] || "";
}

async function welcome(reply) {
  if (reply.server.generation !== list.generation) list = {revision: null, generation: reply.server.generation};
  await watch();
  if (open) follow(open.id);
  else if (window.history.state && window.history.state.id) follow(window.history.state.id);
  loadProviders(client).then(() => { if (open) drawHeader(); }).catch(() => {});
}

/* The list */
async function watch() {
  const params = list.revision != null ? {since: list.revision, generation: list.generation} : {};
  const reply = await client.paged("agents/sessions.watch", params, "rows");
  if (reply.reset || list.revision == null) rows.clear();
  applyRows(reply.rows, reply.removed);
  list.revision = reply.revision;
  drawList();
}

function applyRows(changed = [], removed = []) {
  for (const row of changed) rows.set(row.id, row);
  for (const id of removed) rows.delete(typeof id === "string" ? id : id.id);
}

function drawList() {
  const all = [...rows.values()];
  const children = new Map();
  for (const row of all) {
    if (row.parent && rows.has(row.parent)) {
      if (!children.has(row.parent)) children.set(row.parent, []);
      children.get(row.parent).push(row);
    }
  }
  const order = (a, b) => (URGENT[kindOf(a)] ?? 9) - (URGENT[kindOf(b)] ?? 9) || (b.last_time || 0) - (a.last_time || 0);
  const folded = query.toLowerCase();
  const shown = folded
    ? all.filter(row => `${row.title || ""} ${projectOf(row)}`.toLowerCase().includes(folded) || row.id === query).sort(order)
    : all.filter(row => !row.parent || !rows.has(row.parent)).sort(order);
  // Per project, as the Romacs board groups them: a project ranks by its
  // most urgent, then newest, thread.
  const projects = new Map();
  for (const row of shown.slice(0, 300)) {
    const project = projectOf(row);
    if (!projects.has(project)) projects.set(project, []);
    projects.get(project).push(row);
  }
  const nodes = [];
  const add = (row, depth) => {
    const kids = folded ? [] : (children.get(row.id) || []).sort(order);
    nodes.push(rowNode(row, depth, kids.length));
    if (expanded.has(row.id)) for (const kid of kids) add(kid, depth + 1);
  };
  for (const [project, threads] of projects) {
    nodes.push(projectNode(project, threads));
    for (const row of threads) add(row, 0);
  }
  if (!nodes.length) nodes.push(el("p", "empty", rows.size ? "No matching sessions." : "Loading sessions…"));
  $("rows").replaceChildren(...nodes);
}

/* A project: the directory its sessions run in, as the board names it. */
const projectOf = row => (row.cwd || "~").replace(/\/+$/, "").replace(/^\/home\/[^/]+/, "~") || "/";

function projectNode(project, threads) {
  const node = el("div", "project");
  node.title = project;
  node.append(el("span", "project-name", project.split("/").pop() || project), el("span", "project-path", project));
  // The board's rollup: how many threads want the user, failed, or work.
  for (const kind of Object.keys(URGENT)) {
    const count = threads.filter(row => kindOf(row) === kind).length;
    if (!count) continue;
    const mark = el("span", "dot");
    mark.dataset.kind = kind;
    const tally = el("span", "tally", String(count));
    tally.prepend(mark);
    node.append(tally);
  }
  const add = el("button", "count", "+");
  add.type = "button";
  add.setAttribute("aria-label", `New session in ${project}`);
  add.onclick = () => newSession({cwd: threads[0].cwd});
  node.append(add);
  return node;
}

function rowNode(row, depth, kids) {
  const node = el("div", "row");
  node.dataset.id = row.id;
  node.style.setProperty("--depth", depth);
  if (open && open.id === row.id) node.setAttribute("aria-current", "true");
  if (kindOf(row) === "idle") node.classList.add("quiet");
  const title = el("span", "row-title", row.title || "Untitled session");
  const meta = el("span", "row-time", ago(row.last_time));
  node.title = `${row.title || "Untitled session"} · ${stateOf(row)[0]}`;
  node.append(dot(row), title);
  if (kids) {
    const shown = expanded.has(row.id);
    const toggle = el("button", "count", `${shown ? "▾" : "▸"} ⑂ ${kids}`);
    toggle.type = "button";
    toggle.setAttribute("aria-expanded", String(shown));
    toggle.setAttribute("aria-label", `${shown ? "Hide" : "Show"} ${kids} threads`);
    toggle.onclick = event => {
      event.stopPropagation();
      if (shown) expanded.delete(row.id); else expanded.add(row.id);
      drawList();
    };
    node.append(toggle);
  }
  node.append(meta);
  node.onclick = () => visit(row.id);
  return node;
}

/* One session, followed */
/* Navigation: each session opened is a step of the browser's history, so
   its back (the phone's edge swipe, its back button) returns to where it
   came from: the board, or the session before. */
function visit(id) {
  if (open && open.id === id) return;
  const depth = (window.history.state && window.history.state.depth || 0) + 1;
  window.history.pushState({id, depth}, "");
  follow(id);
}

function board() {
  if (open) client.request("agents/session.close", {id: open.id}).catch(() => {});
  open = null;
  generation++;
  chat.reset();
  document.body.dataset.view = "list";
  drawList();
  scrollTo(0, 0);
}

addEventListener("popstate", event => {
  const id = event.state && event.state.id;
  if (id) follow(id); else board();
});

async function follow(id) {
  const mine = ++generation;
  if (open && open.id !== id) client.request("agents/session.close", {id: open.id}).catch(() => {});
  const fresh = !open || open.id !== id;
  open = {id, seq: 0, units: [], from: null, held: [], pulling: true, pending: new Map(), queue: [], row: rows.get(id) || null};
  document.body.dataset.view = "thread";
  if (fresh) { $("message").value = ""; chat.reset(); }
  drawHeader();
  drawList();
  try {
    const reply = await client.paged("agents/session.open", {id}, "pending");
    if (mine !== generation) return;
    open.row = reply.row || open.row;
    for (const request of reply.pending || []) open.pending.set(request.handle.id, request);
    open.queue = reply.queue || [];
    const history = await readHistory({id, upto: reply.cursor.seq, turns: 3});
    if (mine !== generation) return;
    if (history.reset) return follow(id);
    open.cursor = reply.cursor;
    open.units = history.units;
    open.from = history.from;
    open.seq = reply.cursor.seq;
    redraw(true);
    const held = open.held;
    open.pulling = false;
    open.held = [];
    for (const [method, params] of held) sessionNotice(method, params);
  } catch (err) {
    if (mine === generation) notice(err.message);
  }
}

async function readHistory(params) {
  return client.paged("agents/session.history", params, "units");
}

async function earlier() {
  if (!open || open.from == null) return;
  const mine = generation;
  const first = open.units.length ? open.units[0].seq : open.seq + 1;
  const history = await readHistory({id: open.id, upto: first - 1, turns: 3});
  if (mine !== generation) return;
  if (history.reset) return follow(open.id);
  const height = scroller.scrollHeight, top = scroller.scrollTop;
  open.units = [...history.units, ...open.units];
  open.from = history.from;
  redraw(false);
  scroller.scrollTop = top + scroller.scrollHeight - height;
}

function redraw(toBottom) {
  chat.reset();
  for (const unit of open.units) for (const event of unit.events) chat.draw(event);
  $("earlier").hidden = open.from == null;
  drawHeader();
  drawPending();
  drawQueue();
  if (toBottom) toEnd();
}

function drawHeader() {
  const row = open && (open.row || rows.get(open.id));
  $("title").textContent = row ? row.title || "Untitled session" : "";
  const meta = [];
  if (row) {
    const [word] = stateOf(row);
    meta.push(dot(row), el("span", null, row.activity ? `${word}: ${row.activity}` : word));
    if (row.parent) {
      const parent = rows.get(row.parent);
      const link = el("button", "parent", `↑ ${parent ? parent.title || "parent" : "parent"}`);
      link.onclick = () => visit(row.parent);
      meta.push(el("span", "sep", "·"), link);
    }
  }
  $("meta").replaceChildren(...meta);
  drawComposer();
}

/* Notifications */
function notify(method, params) {
  if (method === "agents/sessions.changed") {
    if (params.stale || list.revision == null || params.revision !== list.revision + 1) return watch().catch(() => {});
    applyRows(params.rows, params.removed);
    list.revision = params.revision;
    if (open && (params.rows || []).some(row => row.parent === open.id)) drawActivity();
    if (open && params.rows) for (const row of params.rows) if (row.id === open.id) { open.row = row; drawHeader(); }
    return drawList();
  }
  if (open && params.session === open.id) {
    if (open.pulling) open.held.push([method, params]);
    else sessionNotice(method, params);
  }
}

function sessionNotice(method, params) {
  switch (method) {
    case "agents/event": {
      if (params.gap) return follow(open.id);
      if (!(params.seq > open.seq)) return;
      open.seq = params.seq;
      open.units.push({seq: params.seq, events: params.events});
      const pinned = nearBottom();
      for (const event of params.events) chat.draw(event);
      drawActivity();
      if (pinned) toEnd();
      return;
    }
    case "agents/session.changed":
      open.row = params.row;
      rows.set(params.row.id, params.row);
      drawHeader();
      return drawList();
    case "agents/pending.added":
      open.pending.set(params.request.handle.id, params.request);
      return drawPending();
    case "agents/pending.answering": {
      const request = open.pending.get(params.handle.id);
      if (request) request.answering = true;
      return drawPending();
    }
    case "agents/pending.taken":
    case "agents/pending.resolved":
      open.pending.delete(params.handle.id);
      return drawPending();
    case "agents/queue.changed": {
      const removed = new Set(params.removed || []);
      open.queue = [...open.queue.filter(item => !removed.has(item.id)), ...(params.added || [])];
      return drawQueue();
    }
  }
}

/* Pending requests: what the session waits on, with its choices. */
function drawPending() {
  const blocks = [];
  for (const request of open ? open.pending.values() : []) blocks.push(pendingBlock(request));
  $("pending").replaceChildren(...blocks);
}

const CHOICE_WORDS = {
  "allow once": "Allow", "allow turn": "Allow for this turn", "allow session": "Allow for session",
  "deny once": "Deny", "deny turn": "Deny", "deny session": "Deny for session",
};

function pendingBlock(request) {
  const block = el("div", "ask");
  const what = request.kind === "plan" ? "📋 Proceed with this plan?"
    : request.kind === "question" ? "⚠ Asks you"
    : request.tool ? `⚠ ${toolRow(request.tool.name, request.tool.input)}` : `⚠ ${request.kind}`;
  block.append(el("div", "ask-head", what));
  if (request.tool && request.tool.reason) block.append(el("div", "ask-reason", request.tool.reason));
  if (request.plan) block.append(el("pre", "ask-plan", typeof request.plan === "string" ? request.plan : JSON.stringify(request.plan, null, 2)));
  const answers = {};
  for (const question of request.questions || []) {
    const box = el("div", "question");
    box.append(el("div", "q-text", question.text));
    const chosen = new Set();
    answers[question.id] = {options: [], text: null};
    const buttons = el("div", "choices");
    for (const option of question.options || []) {
      const button = el("button", "choice", option.label);
      button.type = "button";
      if (option.description) button.title = option.description;
      button.onclick = () => {
        if (question.select !== "many") { chosen.clear(); for (const b of buttons.children) b.classList.remove("on"); }
        if (chosen.has(option.id)) { chosen.delete(option.id); button.classList.remove("on"); }
        else { chosen.add(option.id); button.classList.add("on"); }
        answers[question.id].options = [...chosen];
      };
      buttons.append(button);
    }
    box.append(buttons);
    if (question.free_text) {
      const input = el("input", "q-free");
      input.placeholder = "Your answer";
      input.oninput = () => { answers[question.id].text = input.value || null; };
      box.append(input);
    }
    block.append(box);
  }
  const actions = el("div", "choices");
  if (request.answering) actions.append(el("span", "ask-note", "Answering…"));
  else for (const choice of request.choices || [{decision: "allow"}, {decision: "deny"}]) {
    const key = `${choice.decision} ${choice.scope || "once"}`;
    const button = el("button", `choice ${choice.decision}`, request.kind === "plan"
      ? (choice.decision === "allow" ? "Proceed" : "Keep planning") : CHOICE_WORDS[key] || key);
    button.type = "button";
    button.onclick = () => answer(request, choice, request.questions ? answers : null, block);
    actions.append(button);
  }
  block.append(actions);
  return block;
}

async function answer(request, choice, answers, block) {
  for (const button of block.querySelectorAll("button")) button.disabled = true;
  try {
    await client.command("agents/answer", {id: open.id, handle: request.handle, decision: choice.decision,
      ...(choice.scope ? {scope: choice.scope} : {}), ...(answers ? {answers} : {})});
  } catch (err) {
    notice(err.kind === "request-gone" ? "Already answered." : err.message);
    for (const button of block.querySelectorAll("button")) button.disabled = false;
  }
}

/* The activity: live delegated threads and the harness's running subagents
   (romacs-agent-log-activity.el), just above the composer. */
const LIVE = {
  working: ["●", "working", "Working"], approval: ["◆", "you", "Needs approval"], question: ["◆", "you", "Asks you"],
  watching: ["⏳", "", "Job"], waiting: ["👥", "", "Workers"],
};

function worker(className, slot, name, doing, onclick) {
  const node = el("button", `worker ${className}`);
  node.type = "button";
  node.append(el("span", `slot ${slot[1]}`, slot[0]));
  if (className === "thread") node.append(el("span", "icon-romacs", "◈"));
  node.append(el("span", "name", name), el("span", "doing", doing));
  node.title = `${name} · ${doing}`;
  node.onclick = onclick;
  return node;
}

const folded = new Set();  // activity sections shown as their heading alone

function section(name, items) {
  if (!items.length) return [];
  const shut = folded.has(name);
  const head = el("button", "activity-head", `${name} (${items.length}) ${shut ? "▸" : "▾"}`);
  head.type = "button";
  head.setAttribute("aria-expanded", String(!shut));
  head.onclick = () => { if (shut) folded.delete(name); else folded.add(name); drawActivity(); };
  return shut ? [head] : [head, ...items];
}

function drawActivity() {
  const threads = open ? [...rows.values()].filter(row => row.parent === open.id && LIVE[row.key]) : [];
  const subagents = open ? chat.running() : [];
  $("activity").replaceChildren(
    ...section("Threads", threads.map(row => {
      const [glyph, kind, word] = LIVE[row.key];
      return worker("thread", [glyph, kind], row.title || "Delegated thread", row.activity || word, () => visit(row.id));
    })),
    ...section("Subagents", subagents.map(agent => worker("subagent", ["●", ""], agent.title, agent.activity, () => {
      agent.entry.scrollIntoView({block: "center", behavior: "smooth"});
      agent.entry.classList.remove("flash"); void agent.entry.offsetWidth; agent.entry.classList.add("flash");
    }))));
}

/* The queue: messages waiting for the turn, as the chat's composer shows them. */
function drawQueue() {
  const items = (open ? open.queue : []).map(item => el("div", "queued", `» ${item.text}`));
  $("queue").replaceChildren(...items);
}

/* The composer */
const working = () => open && open.row && kindOf(open.row) === "working";

function drawComposer() {
  drawModel();
  drawActivity();
  const stop = working() && !$("message").value.trim();
  $("send").dataset.mode = stop ? "stop" : "send";
  $("send").setAttribute("aria-label", stop ? "Interrupt the turn" : "Send");
}

async function submit(mode = "now") {
  if (!open) return;
  const text = $("message").value;
  if (!text.trim()) {
    if (working()) return interrupt();
    return;
  }
  const draft = open.draft && open.draft.text === text ? open.draft : (open.draft = {text, id: uuid()});
  $("send").disabled = true;
  try {
    const result = await client.command("agents/send", {id: open.id, text, mode, draftId: draft.id});
    if (result.state === "written" || result.state === "queued" || result.state === "recorded") {
      if ($("message").value === text) $("message").value = "";
      open.draft = null;
      toEnd();
    } else {
      notice("Romacs could not confirm the message. Send again: it goes only once.");
    }
  } catch (err) {
    notice(err.kind === "not-live" ? "This session isn't running in Romacs." : err.kind === "draft-conflict"
      ? "That draft changed: send again." : `Not sent: ${err.message}`);
    if (err.kind === "draft-conflict") open.draft = null;
  } finally {
    $("send").disabled = false;
    drawComposer();
  }
}

async function interrupt() {
  try { await client.command("agents/interrupt", {id: open.id}); }
  catch (err) { notice(`Not interrupted: ${err.message}`); }
}

/* The model: what the session runs, and choosing another for its next turn */
const providerOf = row => row.provider || row.harness || "";

function drawModel() {
  const row = open && (open.row || rows.get(open.id));
  const chip = $("model");
  chip.hidden = !row;
  if (!row) return;
  const parts = [el("span", "provider", providerOf(row) || "default"), el("span", "name", modelLabel(row.provider, row.model))];
  if (row.effort) parts.push(el("span", "effort", row.effort));
  parts.push(el("span", "caret", "▾"));
  chip.replaceChildren(...parts);
  chip.title = [row.harness, row.provider, row.model, row.effort].filter(Boolean).join(" · ");
}

function chooseModel() {
  const row = open && (open.row || rows.get(open.id));
  if (!row) return;
  const provider = providerOf(row);
  $("switch-provider").textContent = row.harness && row.harness !== provider ? `${provider} (${row.harness})` : provider;
  $("switch-model").dataset.provider = row.provider || "";
  fillModels($("switch-model"), row.provider, row.model || "");
  fillEfforts($("switch-effort"), row.provider, row.model, row.effort || "");
  $("switch").hidden = false;
}

async function switchModel(event) {
  event.preventDefault();
  const model = $("switch-model").value, effort = $("switch-effort").value;
  $("switch-go").disabled = true;
  try {
    await client.command("agents/select", {id: open.id, ...(model ? {model} : {}), ...(effort ? {effort} : {})});
    $("switch").hidden = true;
  } catch (err) {
    notice(err.kind === "unknown-method" ? "This Romacs can't switch models from here yet (no agents/select)."
      : `Not switched: ${err.message}`);
  } finally {
    $("switch-go").disabled = false;
  }
}

/* Starting a session */
async function newSession(from) {
  const sheet = $("start");
  sheet.hidden = false;
  fillProviders($("start-provider"), from ? from.provider : "");
  $("start-model").dataset.provider = "";
  fillModels($("start-model"), $("start-provider").value, from ? from.model : "");
  fillEfforts($("start-effort"), $("start-provider").value, $("start-model").value, from ? from.effort : "");
  const select = $("project");
  select.replaceChildren(el("option", null, "Loading projects…"));
  try {
    const reply = await client.paged("agents/projects.list", {}, "projects");
    const projects = (reply.projects || []).sort((a, b) => (b.last_time || 0) - (a.last_time || 0));
    select.replaceChildren(...projects.map(project => {
      const option = el("option", null, project.cwd.replace(/^\/home\/[^/]+/, "~"));
      option.value = project.cwd;
      option.selected = !!from && project.cwd === from.cwd;
      return option;
    }));
  } catch (err) {
    select.replaceChildren(el("option", null, "Could not list projects"));
  }
  $("prompt").focus();
}

async function start(event) {
  event.preventDefault();
  const cwd = $("project").value, prompt = $("prompt").value.trim();
  if (!cwd) return;
  $("start-go").disabled = true;
  try {
    const choice = {provider: $("start-provider").value, model: $("start-model").value, effort: $("start-effort").value};
    for (const key in choice) if (!choice[key]) delete choice[key];
    const result = await client.command("agents/start", {cwd, ...choice, ...(prompt ? {prompt} : {})});
    $("start").hidden = true;
    $("prompt").value = "";
    if (result.id) visit(result.id);
  } catch (err) {
    notice(`Not started: ${err.message}`);
  } finally {
    $("start-go").disabled = false;
  }
}

/* Small things */
let noticeTimer = 0;
function notice(text) {
  $("notice").textContent = text;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { $("notice").textContent = ""; }, 6000);
}

const scroller = $("scroller");
const toEnd = () => { scroller.scrollTop = scroller.scrollHeight; };
const nearBottom = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 120;
let pinned = true;
scroller.addEventListener("scroll", () => { pinned = nearBottom(); }, {passive: true});
addEventListener("resize", () => { if (open && pinned) toEnd(); });
document.addEventListener("visibilitychange", () => { if (!document.hidden) client.wake(); });
setInterval(() => { if (!document.hidden) for (const node of document.querySelectorAll(".row-time")) {
  const row = rows.get(node.parentElement.dataset.id);
  if (row) node.textContent = ago(row.last_time);
} }, 30000);

// The arrow goes to the board, back past every session opened since.
$("back").onclick = () => {
  const depth = window.history.state && window.history.state.depth;
  if (depth) window.history.go(-depth); else board();
};
$("earlier").onclick = () => earlier().catch(err => notice(err.message));
$("search").onsubmit = event => event.preventDefault();
$("query").oninput = () => { query = $("query").value.trim(); drawList(); };
$("composer").onsubmit = event => { event.preventDefault(); submit(); };

// Holding send queues the message for after the turn (mode "next"), as
// the Romacs composer's queue does; a tap sends it now.
let holdTimer = 0, held = false;
const send = $("send");
send.addEventListener("pointerdown", () => {
  held = false;
  if (!$("message").value.trim()) return;
  send.classList.add("holding");
  holdTimer = setTimeout(() => {
    held = true;
    send.classList.remove("holding");
    navigator.vibrate?.(15);
    submit("next");
  }, 450);
});
const release = () => { clearTimeout(holdTimer); send.classList.remove("holding"); };
for (const type of ["pointerup", "pointerleave", "pointercancel"]) send.addEventListener(type, release);
send.addEventListener("click", event => { if (held) { event.preventDefault(); held = false; } });
send.addEventListener("contextmenu", event => event.preventDefault());
$("message").oninput = drawComposer;
$("message").onkeydown = event => {
  if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); submit(); }
};
$("new").onclick = () => newSession();
$("start-form").onsubmit = start;
$("start-cancel").onclick = () => { $("start").hidden = true; };
linkPickers({provider: $("start-provider"), model: $("start-model"), effort: $("start-effort")});
linkPickers({model: $("switch-model"), effort: $("switch-effort")});
$("model").onclick = chooseModel;
$("switch-form").onsubmit = switchModel;
$("switch-cancel").onclick = () => { $("switch").hidden = true; };
$("switch-new").onclick = () => {
  const row = open && (open.row || rows.get(open.id));
  $("switch").hidden = true;
  newSession(row && {cwd: row.cwd, provider: row.provider, model: row.model, effort: row.effort});
};
