// The phone client: the session list and one followed session, mirrored from
// the Romacs agents service (doc/agent-protocol.org) as its own client model
// (romacs-agent-client.el) mirrors it.

import {connect, uuid} from "./protocol.js";
import {URGENT, stateOf, kindOf, isSettled, buildListView} from "./list.js";
import {Chat} from "./chat.js";
import {toolRow} from "./rows.js";
import {loadProviders, modelLabel, fillModels, fillEfforts, linkPickers} from "./models.js";
import {swipeable, whenStill} from "./swipe.js";
import {pinned as isPinned, togglePin} from "./pins.js";
import {makeDraft} from "./draft.js";
import {loadHistory, mergeOpenedSession} from "./session.js";
import {initLightbox, makeTray} from "./images.js";

const $ = id => document.getElementById(id);
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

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
let list = {status: "loading", error: null, revision: null, generation: null, seq: 0};
let open = null;                 // the followed session
let generation = 0;              // raised by each follow, so a stale reply is dropped
let query = "";
let settledView = !!(window.history.state && window.history.state.settled);  // the Settled section shows
const chat = new Chat($("events"));

const client = connect({onWelcome: welcome, onNotify: notify, onState: connectionState});

function connectionState(state, err) {
  document.body.dataset.connection = state;
  const failed = err && err.message ? `Romacs refused the connection: ${err.message}` : "Romacs refused the connection";
  $("connection").textContent = {connecting: "Connecting to Romacs…", closed: "Reconnecting…", failed}[state] || "";
}

async function welcome(reply) {
  if (reply.server.generation !== list.generation) {
    list = {...list, revision: null, generation: reply.server.generation};
  }
  loadProviders(client).then(() => { if (open) drawHeader(); }).catch(() => {});
  await watch();
  if (open) follow(open.id);
  else if (window.history.state && window.history.state.id) follow(window.history.state.id);
}

/* The list */
async function watch() {
  const mine = ++list.seq;
  if (list.status !== "ready") {
    list.status = "loading";
    list.error = null;
    drawList();
  }
  const params = list.revision != null ? {since: list.revision, generation: list.generation} : {};
  try {
    const reply = await client.paged("agents/sessions.watch", params, "rows");
    if (mine !== list.seq) return;
    if (reply.reset || list.revision == null) rows.clear();
    applyRows(reply.rows, reply.removed);
    list.revision = reply.revision;
    list.status = "ready"; list.error = null;
    if (open && rows.has(open.id)) { open.row = rows.get(open.id); chat.reconcile(open.row.workers); drawHeader(); }
    drawList();
  } catch (err) {
    if (mine !== list.seq) return;
    list.status = "error";
    list.error = err.message || "Request failed";
    if (rows.size) notice(`Could not refresh sessions: ${list.error}`);
    drawList();
  }
}

function applyRows(changed = [], removed = []) {
  for (const row of changed) rows.set(row.id, row);
  for (const id of removed) rows.delete(typeof id === "string" ? id : id.id);
}

function drawList() { whenStill(paintList); }

function errorBox(headline, detail, onRetry) {
  const box = el("div", "empty empty-error");
  box.append(el("p", null, headline));
  if (detail) box.append(el("p", "empty-detail", detail));
  const retry = el("button", "btn", "Retry");
  retry.type = "button";
  retry.onclick = onRetry;
  box.append(retry);
  return box;
}

function emptyListNode(settledCount = 0) {
  if (list.status === "error" && !rows.size) return errorBox("Could not load sessions.", list.error, () => watch());
  if (list.status === "loading" && !rows.size) return el("p", "empty", "Loading sessions…");
  if (query) return el("p", "empty", "No matching sessions.");
  if (settledView) return el("p", "empty", "Nothing is settled.");
  return el("p", "empty", settledCount ? "All settled." : "No sessions.");
}

function drawTallies(counts) {
  const nodes = [];
  if (!settledView && !query) {
    for (const kind of Object.keys(URGENT)) {
      const count = counts[kind];
      if (!count) continue;
      const mark = el("span", "dot");
      mark.dataset.kind = kind;
      const tally = el("span", "tally", String(count));
      tally.prepend(mark);
      nodes.push(tally);
    }
  }
  $("list-tallies").replaceChildren(...nodes);
}

function paintList() {
  const view = buildListView(rows, {query, settledView, isPinned, isOpen});
  finished = view.finished;
  const nodes = view.items.map(item => rowNode(item));
  if (!nodes.length) nodes.push(emptyListNode(view.settledCount));
  $("rows").replaceChildren(...nodes);
  $("list-label").textContent = settledView ? "Settled" : "Sessions";
  drawTallies(view.counts);
  $("settled").textContent = settledView ? "‹ Active" : `Settled ${view.settledCount}`;
  $("settled").hidden = !settledView && !view.settledCount;
  $("settle-finished").textContent = `Settle ${finished.length}`;
  $("settle-finished").hidden = !finished.length;
}

/* Folds: as the user left a thread, else shut.  (The board opens one
   while a thread under it works; on a phone a campaign's hundred workers
   would bury the list, and the parent's dot already says it.) */
const folds = new Map();  // id -> true (open) or false (closed)
const isOpen = (row, kids) => kids.length > 0 && (folds.get(row.id) ?? false);

let finished = [];

function settleFinished() {
  const sweep = finished.slice();
  actions(`Settle ${sweep.length} finished sessions?`,
    "Completed and idle threads leave the list for Settled. Pinned ones and any that need you or work stay.",
    [[`Settle ${sweep.length}`, () => settleAll(sweep), true]]);
}

async function settleAll(sweep) {
  const results = await Promise.allSettled(sweep.map(row => client.command("agents/settle", {id: row.id, on: true})));
  const failed = results.filter(r => r.status === "rejected" || r.value.state !== "applied").length;
  notice(failed ? `Settled ${sweep.length - failed}; ${failed} could not be.` : `Settled ${sweep.length}.`);
}

/* The Settled section, as the board's toggle shows it: a history step, so
   back returns to the active list. */
function toggleSettled() {
  if (settledView) return window.history.back();
  window.history.pushState({...window.history.state, settled: true}, "");
  settledView = true;
  drawList();
  scrollTo(0, 0);
}

function svgIcon(id) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", `#${id}`);
  svg.append(use);
  return svg;
}

function settleButton(row) {
  const on = !isSettled(row);
  const button = el("button", "settle-btn");
  button.type = "button";
  button.dataset.action = on ? "settle" : "restore";
  if (on && !(kindOf(row) in URGENT)) button.dataset.ready = "true";
  button.setAttribute("aria-label", on ? "Settle session" : "Bring back session");
  button.title = on ? "Settle" : "Bring back";
  button.append(svgIcon(on ? "i-check" : "i-undo"));
  button.onclick = event => { event.stopPropagation(); settle(row.id, on); };
  return button;
}

function foldButton(row, kids, unfolded) {
  const toggle = el("button", "count", `${unfolded ? "▾" : "▸"} ⑂ ${kids}`);
  toggle.type = "button";
  toggle.setAttribute("aria-expanded", String(unfolded));
  toggle.setAttribute("aria-label", `${unfolded ? "Hide" : "Show"} ${kids} threads`);
  toggle.onclick = event => {
    event.stopPropagation();
    folds.set(row.id, !unfolded);
    drawList();
  };
  return toggle;
}

function rowNode({row, project, projectLabel, depth, kidCount, unfolded, context}) {
  const node = el("div", depth ? "row child" : "row todo");
  node.dataset.id = row.id;
  node.style.setProperty("--depth", depth);
  if (open && open.id === row.id) node.setAttribute("aria-current", "true");
  if (context || kindOf(row) === "idle") node.classList.add("quiet");
  const [word] = stateOf(row);
  const status = row.activity ? `${word}: ${row.activity}` : word;
  node.title = `${row.title || "Untitled session"} · ${project} · ${status}`;
  node.append(dot(row));
  if (depth === 0) {
    const body = el("div", "row-body");
    const top = el("div", "row-top");
    if (isPinned("session", row.id)) top.append(el("span", "pin", "📌"));
    top.append(el("span", "row-title", row.title || "Untitled session"));
    const sub = el("div", "row-sub");
    sub.append(el("span", "row-project", projectLabel));
    sub.append(el("span", "sep", "·"), el("span", "row-state", isSettled(row) && !settledView ? "Settled" : status));
    const when = ago(row.last_time);
    if (when) sub.append(el("span", "sep", "·"), el("span", "row-time", when));
    body.append(top, sub);
    node.append(body);
    if (kidCount) node.append(foldButton(row, kidCount, unfolded));
    if (!context) node.append(settleButton(row));
  } else {
    if (isPinned("session", row.id)) node.append(el("span", "pin", "📌"));
    node.append(el("span", "row-title", row.title || "Untitled session"));
    if (kidCount) node.append(foldButton(row, kidCount, unfolded));
    node.append(el("span", "row-time", ago(row.last_time)));
  }
  node.onclick = () => visit(row.id);
  node.addEventListener("contextmenu", () => rowActions(row));
  const on = !isSettled(row);
  return swipeable(node, {label: on ? "Settle" : "Bring back", act: () => settle(row.id, on), hold: () => rowActions(row)});
}

/* Settling: hiding a thread in Settled until brought back, as the board's
   key does.  The list's own update then moves it. */
async function settle(id, on) {
  try {
    const result = await client.command("agents/settle", {id, on});
    if (result.state !== "applied") { notice("That session is gone."); drawList(); }
  } catch (err) {
    notice(err.kind === "unknown-method" ? "This Romacs can't settle from here yet (no agents/settle)."
      : `Not ${on ? "settled" : "brought back"}: ${err.message}`);
    drawList();
  }
}

// Holding a row (or right-clicking it): its actions.
function rowActions(row) {
  const on = !isSettled(row);
  const pin = isPinned("session", row.id);
  actions(row.title || "Untitled session", null, [
    ["Rename", () => openRename(row)],
    [pin ? "Unpin" : "Pin", () => { togglePin("session", row.id); drawList(); }],
    [on ? "Settle" : "Bring back", () => settle(row.id, on), true],
  ]);
}

let renaming = null;

function openRename(row) {
  if (!row) return;
  renaming = row.id;
  const input = $("rename-title");
  input.value = row.title || "";
  $("rename-go").disabled = !input.value.trim();
  $("rename").hidden = false;
  input.focus();
  input.select();
}

async function saveRename(event) {
  event.preventDefault();
  const id = renaming;
  const title = $("rename-title").value.trim();
  if (!id || !title) return;
  $("rename-go").disabled = true;
  try {
    const result = await client.command("agents/rename", {id, title});
    if (result.state === "applied") {
      $("rename").hidden = true;
      renaming = null;
    } else {
      notice("That session is gone.");
    }
  } catch (err) {
    notice(err.kind === "unknown-method" ? "This Romacs can't rename from here yet (no agents/rename)."
      : `Not renamed: ${err.message}`);
  } finally {
    $("rename-go").disabled = !$("rename-title").value.trim();
  }
}

/* The actions sheet: a title, a note, and its choices, each [label, fn, primary]. */
function actions(title, note, choices) {
  $("row-sheet-title").textContent = title;
  $("row-sheet-note").textContent = note || "";
  $("row-sheet-note").hidden = !note;
  $("row-sheet-actions").replaceChildren(...choices.map(([label, fn, primary]) => {
    const button = el("button", primary ? "btn primary" : "btn", label);
    button.type = "button";
    button.onclick = () => { $("row-sheet").hidden = true; fn(); };
    return button;
  }));
  $("row-sheet").hidden = false;
}

/* One session, followed */
/* Navigation: each session opened is a step of the browser's history, so
   its back (the phone's edge swipe, its back button) returns to where it
   came from: the board, or the session before. */
function visit(id) {
  if (open && open.id === id) return;
  const depth = (window.history.state && window.history.state.depth || 0) + 1;
  window.history.pushState({id, depth, settled: settledView}, "");
  follow(id);
}

function board() {
  leaveSession();
  document.body.dataset.view = "list";
  drawList();
  scrollTo(0, 0);
}

addEventListener("popstate", event => {
  const state = event.state || {};
  settledView = !!state.settled;
  if (state.draft) draft();
  else if (!state.id) board();
  else if (open && open.id === state.id) drawList();
  else follow(state.id);
});

async function follow(id) {
  const mine = ++generation;
  if (open && open.id !== id) client.request("agents/session.close", {id: open.id}).catch(() => {});
  const fresh = !open || open.id !== id;
  const prev = fresh ? null : open;
  open = {id, seq: 0, units: [], from: null, held: [], pulling: true, pending: new Map(), queue: [], row: rows.get(id) || null, historyUnsupported: false};
  document.body.dataset.view = "thread";
  if (fresh) { $("message").value = ""; if (tray) tray.clear(); chat.reset(); }
  drawHeader();
  drawList();
  try {
    const reply = await client.paged("agents/session.open", {id}, "pending");
    if (mine !== generation) return;
    open.row = reply.row || open.row;
    for (const request of reply.pending || []) open.pending.set(request.handle.id, request);
    open.queue = reply.queue || [];
    const history = await loadHistory(readHistory, {id, upto: reply.cursor.seq, turns: 3});
    if (mine !== generation) return;
    if (history.reset) return follow(id);
    Object.assign(open, mergeOpenedSession(prev, reply, history));
    redraw(true);
    const held = open.held;
    open.pulling = false;
    open.held = [];
    for (const [method, params] of held) sessionNotice(method, params);
  } catch (err) {
    if (mine !== generation) return;
    notice(err.message);
    if (!open.units.length) $("events").replaceChildren(errorBox("Could not open session.", err.message, () => follow(id)));
  }
}

async function readHistory(params) {
  return client.paged("agents/session.history", params, "units");
}

async function earlier() {
  if (!open || open.from == null) return;
  const mine = generation;
  const first = open.units.length ? open.units[0].seq : open.seq + 1;
  const history = await loadHistory(readHistory, {id: open.id, upto: first - 1, turns: 3});
  if (mine !== generation) return;
  if (history.reset) return follow(open.id);
  if (history.unsupported) {
    open.from = null;
    $("earlier").hidden = true;
    return;
  }
  const height = scroller.scrollHeight, top = scroller.scrollTop;
  open.units = [...history.units, ...open.units];
  open.from = history.from;
  redraw(false);
  scroller.scrollTop = top + scroller.scrollHeight - height;
}

function redraw(toBottom) {
  chat.reset();
  if (open.historyUnsupported) chat.note({}, "History isn't served for this session — showing live events.");
  for (const unit of open.units) for (const event of unit.events) chat.draw(event, unit.seq);
  const row = open.row || rows.get(open.id);
  if (row) chat.reconcile(row.workers);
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
    if (params.stale || list.revision == null || params.revision !== list.revision + 1) return watch();
    applyRows(params.rows, params.removed);
    list.revision = params.revision;
    if (open && (params.rows || []).some(row => row.parent === open.id)) drawActivity();
    if (open && params.rows) for (const row of params.rows) if (row.id === open.id) { open.row = row; chat.reconcile(row.workers); drawHeader(); }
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
      for (const event of params.events) chat.draw(event, params.seq);
      drawActivity();
      if (pinned) toEnd();
      return;
    }
    case "agents/session.changed":
      open.row = params.row; chat.reconcile(params.row.workers);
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
      if (!agent.entry) return;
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
let tray = null;

function hasDraftContent() {
  return Boolean($("message").value.trim() || (tray && tray.paths().length));
}

function drawComposer() {
  drawModel();
  drawActivity();
  const busy = Boolean(tray && tray.uploading());
  const stop = working() && !hasDraftContent() && !busy;
  $("send").dataset.mode = stop ? "stop" : "send";
  $("send").disabled = busy;
  $("send").setAttribute("aria-label", stop ? "Interrupt the turn" : "Send");
}

async function submit(mode = "now") {
  if (!open || (tray && tray.uploading())) return;
  const text = $("message").value;
  const images = tray ? tray.paths() : [];
  if (!text.trim() && !images.length) {
    if (working()) return interrupt();
    return;
  }
  const key = JSON.stringify([text, images]);
  const draft = open.draft && open.draft.key === key ? open.draft : (open.draft = {key, id: uuid()});
  $("send").disabled = true;
  try {
    const params = {id: open.id, text, mode, draftId: draft.id, ...(images.length ? {images} : {})};
    const result = await client.command("agents/send", params);
    if (result.state === "written" || result.state === "queued" || result.state === "recorded") {
      if ($("message").value === text) $("message").value = "";
      if (tray) tray.clear();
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

/* Starting a session: the draft view, a step of history like a session */
const showDraft = makeDraft({client, isPinned, notice, started: id => {
  window.history.replaceState({id, depth: window.history.state.depth, settled: settledView}, "");
  follow(id);
}});

function leaveSession() {
  if (open) client.request("agents/session.close", {id: open.id}).catch(() => {});
  open = null;
  generation++;
  if (tray) tray.clear();
  chat.reset();
}

function newSession(from) {
  const state = window.history.state || {};
  const step = {draft: true, depth: state.draft ? state.depth : (state.depth || 0) + 1, settled: settledView};
  if (state.draft) window.history.replaceState(step, ""); else window.history.pushState(step, "");
  draft(from);
}

function draft(from) {
  leaveSession();
  document.body.dataset.view = "draft";
  drawList();
  showDraft(from);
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
document.addEventListener("visibilitychange", () => {
  if (document.hidden) return;
  client.wake();
  if (list.status === "error") watch();
});
setInterval(() => { if (!document.hidden) for (const node of document.querySelectorAll(".row-time")) {
  const id = node.closest(".row")?.dataset.id;
  const row = id && rows.get(id);
  if (row) node.textContent = ago(row.last_time);
} }, 30000);

// The arrow goes to the board, back past every session opened since.
const toBoard = () => {
  const depth = window.history.state && window.history.state.depth;
  if (depth) window.history.go(-depth); else board();
};
$("back").onclick = toBoard;
$("draft-back").onclick = toBoard;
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
  if (!hasDraftContent()) return;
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
$("settled").onclick = toggleSettled;
$("settle-finished").onclick = settleFinished;
$("row-sheet-cancel").onclick = () => { $("row-sheet").hidden = true; };
$("title").onclick = () => openRename(open && (open.row || rows.get(open.id)));
$("title").onkeydown = event => {
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    openRename(open && (open.row || rows.get(open.id)));
  }
};
$("rename-title").oninput = () => { $("rename-go").disabled = !$("rename-title").value.trim(); };
$("rename-form").onsubmit = saveRename;
$("rename-cancel").onclick = () => { $("rename").hidden = true; renaming = null; };
$("rename").addEventListener("click", event => {
  if (event.target === $("rename")) { $("rename").hidden = true; renaming = null; }
});
linkPickers({model: $("switch-model"), effort: $("switch-effort")});
$("model").onclick = chooseModel;
$("switch-form").onsubmit = switchModel;
$("switch-cancel").onclick = () => { $("switch").hidden = true; };
$("switch-new").onclick = () => {
  const row = open && (open.row || rows.get(open.id));
  $("switch").hidden = true;
  newSession(row && {cwd: row.cwd, provider: row.provider, model: row.model, effort: row.effort});
};

initLightbox();
tray = makeTray({
  container: $("attachments"), input: $("attach-file"), trigger: $("attach"),
  textarea: $("message"), onChange: drawComposer, notice,
});

drawList();
