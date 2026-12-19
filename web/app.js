import {initCommands} from "./commands.js";
import {composerTray, messageParts} from "./attachments.js";
import {readDraft, writeDraft, clearDraft} from "./drafts.js";
import {initQuote} from "./quote.js";
import {notice} from "./notice.js";
import {pasteText} from "./clipboard.js";
// The phone client: the session list and one followed session, mirrored from
// the Romacs agents service (doc/agent-protocol.org) as its own client model
// (romacs-agent-client.el) mirrors it.

import {cached, save} from "./cache.js";
import {connect, uuid} from "./protocol.js";
import {URGENT, stateOf, kindOf, isSettled, buildListView} from "./list.js";
import {Chat} from "./chat.js";
import {toolRow} from "./rows.js";
import {loadProviders, modelLabel, fillModels, fillEfforts, linkPickers} from "./models.js";
import {swipeable, whenStill} from "./swipe.js";
import {pinned as isPinned, togglePin} from "./pins.js";
import {makeDraft} from "./draft.js";
import {Session} from "./session.js";
import {activityPanel} from "./activity.js";
import {initLightbox} from "./images.js";

const $ = id => document.getElementById(id);
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (tag === "button") node.type = "button";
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
const recent = new Map();
let checkpoint = cached("board");
let heldRows = null;
let open = null;                 // the followed session
let query = "";
let settledView = !!(window.history.state && window.history.state.settled);  // the Settled section shows
const chat = new Chat($("events"));

let outstanding = 0;
const renderActivity = activityPanel($("activity"), {
  visit, ago, jump: id => chat.jump(id),
  onCount(count) { outstanding = count; drawMeta(); },
});
const client = connect({onWelcome: welcome, onNotify: notify, onState: connectionState});

function connectionState(state, err) {
  document.body.dataset.connection = state;
  const failed = err && err.message ? `Romacs refused the connection: ${err.message}` : "Romacs refused the connection";
  $("connection").textContent = {connecting: "Connecting to Romacs…", closed: "Reconnecting…", failed}[state] || "";
}

async function welcome(reply) {
  if (checkpoint) {
    const saved = await checkpoint;
    checkpoint = null;
    if (saved && saved.generation === reply.server.generation && Number.isSafeInteger(saved.revision)
        && Array.isArray(saved.rows) && saved.rows.every(row => typeof row?.id === "string")) {
      applyRows(saved.rows);
      list.generation = saved.generation;
      list.revision = saved.revision;
    }
  }
  if (reply.server.generation !== list.generation) {
    rows.clear();
    recent.clear();
    list = {...list, status: "loading", revision: null, generation: reply.server.generation};
  }
  loadProviders(client).then(() => { if (open) drawHeader(); else newChat.drawModel(); }).catch(() => {});
  watch();
  if (open) follow(open.id);
  else if (window.history.state?.id) follow(window.history.state.id);
  else if (window.history.state?.draft && document.body.dataset.view !== "draft") draft();
}

/* The list */
async function watch() {
  const mine = ++list.seq;
  heldRows = [];
  if (list.status !== "ready") {
    list.status = "loading";
    list.error = null;
    drawList();
  }
  const params = list.revision != null ? {since: list.revision, generation: list.generation} : {};
  try {
    const reply = await client.paged("agents/sessions.watch", params, ["rows", "removed"]);
    if (mine !== list.seq) return;
    const reset = reply.reset || list.revision == null;
    if (reset) rows.clear();
    applyRows(reply.rows, reply.removed);
    list.revision = reply.revision;
    const pending = heldRows;
    heldRows = null;
    list.status = "ready"; list.error = null;
    refreshActivity(reply.rows);
    for (const change of pending) {
      if (!applyChange(change)) return watch();
    }
    // Checkpoint once per subscription, never per streaming event.
    if (reset || reply.rows.length || reply.removed.length || pending.length) {
      save("board", {generation: list.generation, revision: list.revision, rows: [...rows.values()]});
    }
    drawList();
  } catch (err) {
    if (mine !== list.seq) return;
    heldRows = null;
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

const phone = matchMedia("(max-width: 767px)");
phone.addEventListener("change", drawList);
document.addEventListener("visibilitychange", drawList);
let frame = null;
function drawList() {
  if (frame != null || document.hidden || (phone.matches && document.body.dataset.view !== "list")) return;
  frame = requestAnimationFrame(() => {
    frame = null;
    whenStill(paintList);
  });
}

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
  const focused = document.activeElement;
  const rowId = focused?.closest("#rows .row")?.dataset.id;
  $("rows").replaceChildren(...nodes);
  if (rowId && focused.classList.length) {
    const row = document.querySelector(`#rows .row[data-id="${CSS.escape(rowId)}"]`);
    row?.querySelector("." + focused.classList[0])?.focus({preventScroll: true});
  }
  $("list-label").textContent = settledView ? "Settled" : "Sessions";
  drawTallies(view.counts);
  $("settled").textContent = settledView ? "‹ Active" : `Settled ${view.settledCount}`;
  $("settled").hidden = !settledView && !view.settledCount;
  $("settle-finished").textContent = `Settle ${finished.length}`;
  $("settle-finished").hidden = !finished.length || list.status !== "ready";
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
    const body = el("button", "row-body");
    const top = el("span", "row-top");
    if (isPinned("session", row.id)) top.append(el("span", "pin", "📌"));
    top.append(el("span", "row-title", row.title || "Untitled session"));
    const sub = el("span", "row-sub");
    if (row.activity) sub.classList.add("has-activity");
    sub.append(el("span", "row-project", projectLabel));
    sub.append(el("span", "row-state", isSettled(row) && !settledView ? "Settled" : status));
    const when = ago(row.last_time);
    if (when) sub.append(el("span", "row-time", when));
    body.append(top, sub);
    node.append(body);
    if (kidCount) node.append(foldButton(row, kidCount, unfolded));
    if (!context) node.append(settleButton(row));
  } else {
    if (isPinned("session", row.id)) node.append(el("span", "pin", "📌"));
    node.append(el("button", "row-title", row.title || "Untitled session"));
    if (kidCount) node.append(foldButton(row, kidCount, unfolded));
    node.append(el("span", "row-time", ago(row.last_time)));
  }
  node.onclick = () => visit(row.id);
  const showActions = () => rowActions(row, project + " · " + status);
  node.addEventListener("contextmenu", showActions);
  const on = !isSettled(row);
  return swipeable(node, {label: on ? "Settle" : "Bring back", act: () => settle(row.id, on), hold: showActions});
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
function rowActions(row, detail) {
  const on = !isSettled(row);
  const pin = isPinned("session", row.id);
  actions(row.title || "Untitled session", detail, [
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
  $("rename").showModal();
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
      $("rename").close();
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
    button.onclick = () => { $("row-sheet").close(); fn(); };
    return button;
  }));
  $("row-sheet").showModal();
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
  for (const dialog of document.querySelectorAll("dialog[open]")) dialog.close();
  const state = event.state || {};
  settledView = !!state.settled;
  if (state.draft) draft();
  else if (!state.id) board();
  else if (open && open.id === state.id) drawList();
  else follow(state.id);
});

async function follow(id, retry = true) {
  const previous = open?.id === id ? open : null;
  if (!previous) {
    leaveSession();
    $("message").value = readDraft(id);
  }
  const saved = recent.get(id);
  const session = new Session(id, rows.get(id), (change, events) => {
    if (open === session) sessionChanged(change, events);
  });
  session.draft = previous?.draft;
  open = session;
  document.body.dataset.view = "thread";
  $("earlier").hidden = true;
  drawHeader();
  drawPending();
  drawQueue();
  drawList();
  if (!previous && saved) {
    drawTranscript(saved.history);
    $("earlier").hidden = saved.history.from == null;
    $("earlier").disabled = true;
    restorePosition(saved.top);
  }
  try {
    const result = await session.start(client, previous, recent);
    if (open !== session) return;
    if (result === "reset") {
      recent.delete(id);
      if (retry) return follow(id, false);
      throw new Error("Session history changed again. Reopen to refresh.");
    }
    if (!previous && saved && session.reused === saved.history && session.units.length === saved.history.units.length) {
      renderActivity(session, rows);
      $("earlier").disabled = false;
      return;
    }
    const top = session.resumed ? readingPosition() : null;
    redraw();
    restorePosition(top);
  } catch (err) {
    if (open !== session) return;
    notice(err.message);
    const box = errorBox("Could not load session.", err.message, () => follow(id));
    $("events").prepend(box);
  }
}

async function earlier() {
  const session = open;
  if (!session) return;
  const result = await session.earlier(client);
  if (!result || open !== session) return;
  if (result === "reset") return follow(session.id);
  const height = scroller.scrollHeight, top = scroller.scrollTop;
  redraw();
  scroller.scrollTop = top + scroller.scrollHeight - height;
}

function drawTranscript(history) {
  chat.reset();
  if (history.historyUnsupported) chat.note({}, "History isn't served for this session — showing live events.");
  for (const unit of history.units) for (const event of unit.events) chat.draw(event);
  if (chat.stream) chat.flushNow(chat.stream);
}

function redraw() {
  drawTranscript(open);
  $("earlier").disabled = false;
  $("earlier").hidden = open.from == null;
  renderActivity(open, rows);
}

function drawMeta() {
  const row = open && (open.row || rows.get(open.id));
  $("title").textContent = row ? row.title || "Untitled session" : "";
  const meta = [];
  if (row) {
    const [word] = stateOf(row);
    const status = outstanding && row.key === "completed" ? "Turn completed" : word;
    const state = el("span", null, status);
    if (row.activity) {
      state.title = row.activity;
      state.append(el("span", "detail", ": " + row.activity));
    }
    meta.push(dot(row), state);
    if (outstanding) meta.push(el("span", "sep", "·"), el("span", "pending-count", `${outstanding} subagent${outstanding === 1 ? "" : "s"} pending`));
    if (row.parent) {
      const parent = rows.get(row.parent);
      const link = el("button", "parent", `↑ ${parent ? parent.title || "parent" : "parent"}`);
      link.onclick = () => visit(row.parent);
      meta.push(el("span", "sep", "·"), link);
    }
  }
  $("meta").replaceChildren(...meta);
}

function drawHeader() {
  drawMeta();
  drawComposer();
  renderActivity(open, rows);
}

/* Notifications */
function applyChange(params) {
  if (params.stale || list.revision == null) return false;
  if (params.revision <= list.revision) return true;
  if (params.revision !== list.revision + 1) return false;
  applyRows(params.rows, params.removed);
  list.revision = params.revision;
  refreshActivity(params.rows);
  return true;
}

function notify(method, params) {
  if (method === "agents/sessions.changed") {
    if (heldRows) return heldRows.push(params);
    if (!applyChange(params)) return watch();
    return drawList();
  }
  if (open && params.session === open.id && open.notify(method, params) === "reset") follow(open.id);
}

function refreshActivity(changed = []) {
  if (!open) return;
  const row = changed.find(item => item.id === open.id);
  if (row) {
    open.updateRow(row);
    drawHeader();
  } else renderActivity(open, rows);
}

function sessionChanged(change, events) {
  switch (change) {
    case "ready":
      drawHeader();
      drawPending();
      return drawQueue();
    case "events": {
      const pinned = nearBottom();
      for (const event of events) chat.draw(event);
      renderActivity(open, rows);
      if (pinned) toEnd();
      return;
    }
    case "row":
      rows.set(open.id, open.row);
      drawHeader();
      return drawList();
    case "pending": return drawPending();
    case "queue": return drawQueue();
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
  const busy = Boolean(open?.draft?.sending || tray?.uploading());
  const stop = working() && !hasDraftContent() && !busy;
  $("send").dataset.mode = stop ? "stop" : "send";
  $("send").disabled = busy;
  $("send").setAttribute("aria-label", stop ? "Interrupt the turn" : "Send");
}

async function submit(mode = "now") {
  if (!open || open.draft?.sending || tray.uploading()) return;
  const text = $("message").value;
  const paths = tray.paths();
  if (!text.trim() && !paths.length) {
    if (working()) return interrupt();
    return;
  }
  const key = JSON.stringify([text, paths]);
  const draft = open.draft && open.draft.key === key ? open.draft : (open.draft = {key, id: uuid()});
  draft.sending = true;
  $("send").disabled = true;
  try {
    const params = {id: open.id, mode, draftId: draft.id, ...messageParts(text, paths)};
    const result = await client.command("agents/send", params);
    if (result.state === "written" || result.state === "queued" || result.state === "recorded") {
      clearDraft(params.id, text);
      if (open?.id !== params.id) return;
      if ($("message").value === text) $("message").value = "";
      if (open.draft !== draft) return;
      tray.removeSent(paths);
      open.draft = null;
      toEnd();
    } else {
      if (open?.draft !== draft) return;
      notice("Romacs could not confirm the message. Send again: it goes only once.");
    }
  } catch (err) {
    if (open?.draft !== draft) return;
    notice(err.kind === "not-live" ? "This session isn't running in Romacs." : err.kind === "draft-conflict"
      ? "That draft changed: send again." : `Not sent: ${err.message}`);
    if (err.kind === "draft-conflict") open.draft = null;
  } finally {
    draft.sending = false;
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
  $("switch").showModal();
}

async function switchModel(event) {
  event.preventDefault();
  const model = $("switch-model").value, effort = $("switch-effort").value;
  $("switch-go").disabled = true;
  try {
    await client.command("agents/select", {id: open.id, ...(model ? {model} : {}), ...(effort ? {effort} : {})});
    $("switch").close();
  } catch (err) {
    notice(err.kind === "unknown-method" ? "This Romacs can't switch models from here yet (no agents/select)."
      : `Not switched: ${err.message}`);
  } finally {
    $("switch-go").disabled = false;
  }
}

/* Starting a session: the draft view, a step of history like a session */
const newChat = makeDraft({client, isPinned, notice, started: id => {
  window.history.replaceState({id, depth: window.history.state.depth, settled: settledView}, "");
  follow(id);
}});

function leaveSession() {
  if (document.body.dataset.view === "draft") newChat.clearAttachments();
  if (open) {
    open.remember(recent, readingPosition());
    client.request("agents/session.close", {id: open.id}).catch(() => {});
  }
  open = null;
  renderActivity(null, rows);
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
  newChat.show(from);
}

/* Small things */
for (const button of document.querySelectorAll(".paste")) {
  const field = button.form.querySelector("textarea");
  button.onclick = async () => {
    const session = open, view = document.body.dataset.view;
    button.disabled = true;
    try {
      await pasteText(field, () => open === session && document.body.dataset.view === view, notice);
    } finally {
      button.disabled = false;
    }
  };
}

const scroller = $("scroller");
const toEnd = () => { scroller.scrollTop = scroller.scrollHeight; };
const nearBottom = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 120;
const readingPosition = () => scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop <= 2 ? null : scroller.scrollTop;
function restorePosition(top) {
  scroller.scrollTop = top ?? scroller.scrollHeight;
  pinned = nearBottom();
}
let pinned = true;
scroller.addEventListener("scroll", () => { pinned = nearBottom(); }, {passive: true});
function followLatest() { if (open && pinned) toEnd(); }
addEventListener("resize", followLatest);
scroller.addEventListener("load", followLatest, true);
scroller.addEventListener("loadedmetadata", followLatest, true);
// A taller composer can cover the latest reply without resizing the window.
// Only follow the bottom if the reader was there before the resize.
let previousHeight = scroller.clientHeight;
new ResizeObserver(() => {
  const height = scroller.clientHeight;
  if (open && height < previousHeight &&
      scroller.scrollHeight - previousHeight - scroller.scrollTop <= 2) toEnd();
  previousHeight = height;
}).observe(scroller);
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
$("message").oninput = () => {
  if (open) writeDraft(open.id, $("message").value);
  drawComposer();
};
initQuote();
$("message").onkeydown = event => {
  if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); submit(); }
};
$("new").onclick = () => newSession();
$("settled").onclick = toggleSettled;
$("settle-finished").onclick = settleFinished;
$("row-sheet-cancel").onclick = () => { $("row-sheet").close(); };
$("title").onclick = () => openRename(open && (open.row || rows.get(open.id)));
$("rename-title").oninput = () => { $("rename-go").disabled = !$("rename-title").value.trim(); };
$("rename-form").onsubmit = saveRename;
$("rename-cancel").onclick = () => { $("rename").close(); renaming = null; };
for (const sheet of document.querySelectorAll(".sheet")) {
  sheet.onclick = event => { if (event.target === sheet) sheet.close(); };
  sheet.onclose = () => {
    if (sheet.contains($("notice"))) document.body.append($("notice"));
  };
}
linkPickers({model: $("switch-model"), effort: $("switch-effort")});
$("model").onclick = chooseModel;
$("switch-form").onsubmit = switchModel;
$("switch-cancel").onclick = () => { $("switch").close(); };
$("switch-new").onclick = () => {
  const row = open && (open.row || rows.get(open.id));
  $("switch").close();
  newSession(row && {cwd: row.cwd, provider: row.provider, model: row.model, effort: row.effort});
};

initLightbox();
tray = composerTray("", drawComposer, notice);

drawList();
initCommands({rows, visit, board: toBoard, latest: toEnd});
