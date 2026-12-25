import {finishLaunch} from "./launch.js";
import {$, el} from "./dom.js";
import {makeInbox, dot} from "./inbox.js";
import {ago, activityOf, titleOf} from "./entry.js";
import {isUnread, markRead, markUnread, pruneSeen, watchSeen} from "./seen.js";
import {initCommands} from "./commands.js";
import {initCompletion} from "./completion.js";
import {composerTray, messageParts} from "./attachments.js";
import {readDraft, writeDraft, clearDraft, draftSkills, retainedSkills} from "./drafts.js";
import {initSearch} from "./search.js";
import {initQuote} from "./quote.js";
import {notice} from "./notice.js";
import {pasteText} from "./clipboard.js";
// The phone client: the session list and one followed session, mirrored from
// the Romacs agents service (doc/agent-protocol.org) as its own client model
// (romacs-agent-client.el) mirrors it.

import {cached, save} from "./cache.js";
import {connect, uuid} from "./protocol.js";
import {stateOf, isSettled, indexRows, needsYou, projectLabels, projectOf} from "./list.js";
import {hueOf} from "./hues.js";
import {Chat} from "./chat.js";
import {buildAnswerPayload, pendingView} from "./pending.js";
import {loadProviders, modelLabel, fillModels, fillEfforts, linkPickers} from "./models.js";
import {whenStill} from "./swipe.js";
import {pinned as isPinned, togglePin} from "./pins.js";
import {makeDraft} from "./draft.js";
import {Session} from "./session.js";
import {activityPanel} from "./activity.js";
import {initLightbox} from "./images.js";

/* State */
const rows = new Map();          // id -> row; only applyRows changes it
let index = null;                // what the inbox derives from the rows, until one changes
let list = {status: "loading", error: null, revision: null, generation: null, seq: 0};
const recent = new Map();
let checkpoint = cached("board");
let heldRows = null;
let open = null;                 // the followed session
let query = "";
let settledView = !!(window.history.state && window.history.state.settled);  // the Settled section shows
const chat = new Chat($("events"), {painted: followLatest, visit: visitNamed});

// Open the session a message names: by its id, or by a title only one has.
// Found when asked for, as its row may come after the message.
function visitNamed(id, title) {
  const named = id ? [rows.get(id)].filter(Boolean) : [...rows.values()].filter(row => row.title === title);
  if (named.length === 1) visit(named[0].id);
  else notice(named.length ? `${named.length} sessions are called ${title}.` : `${title} is not in Romacs' list.`);
}

let outstanding = 0;
const renderActivity = activityPanel($("activity"), {
  visit, ago, jump: id => chat.jump(id),
  onCount(count) { outstanding = count; drawMeta(); },
});
let selectedSkills = [];
let canComplete = false;
const client = connect({onWelcome: welcome, onNotify: notify, onState: connectionState});

function connectionState(state, err) {
  if (state === "closed" || state === "failed") {
    finishLaunch();
    canComplete = false;
    invalidate();
    newChat.invalidate();
  }
  document.body.dataset.connection = state;
  const failed = err && err.message ? `Romacs refused the connection: ${err.message}` : "Romacs refused the connection";
  $("connection").textContent = {connecting: "Connecting to Romacs…", closed: "Reconnecting…", failed}[state] || "";
}

async function welcome(reply) {
  canComplete = reply.capabilities?.includes("complete") ?? false;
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
    applyRows([], [], true);
    recent.clear();
    // Another service: what the open session holds is no base to resume from.
    if (open) open.complete = false;
    list = {...list, status: "loading", revision: null, generation: reply.server.generation};
  }
  loadProviders(client).then(() => { drawList(); if (open) drawHeader(); else newChat.drawModel(); }).catch(() => {});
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
    applyRows(reply.rows, reply.removed, reset);
    list.revision = reply.revision;
    const pending = heldRows;
    heldRows = null;
    list.status = "ready"; list.error = null;
    pruneSeen(rows);
    refreshActivity(reply.rows);
    for (const change of pending) {
      if (!applyChange(change)) return watch();
    }
    drawList();
    // Checkpoint once per subscription, never per streaming event, and after
    // the inbox has painted: copying every row holds the page.
    if (reset || reply.rows.length || reply.removed.length || pending.length) setTimeout(checkpointBoard, 300);
  } catch (err) {
    if (mine !== list.seq) return;
    heldRows = null;
    list.status = "error";
    list.error = err.message || "Request failed";
    if (rows.size) notice(`Could not refresh sessions: ${list.error}`);
    drawList();
  }
}

function checkpointBoard() {
  if (list.status !== "ready") return;
  save("board", {generation: list.generation, revision: list.revision, rows: [...rows.values()]});
}

function applyRows(changed = [], removed = [], reset = false) {
  index = null;
  if (reset) rows.clear();
  for (const row of changed) rows.set(row.id, row);
  for (const id of removed) rows.delete(typeof id === "string" ? id : id.id);
}

const phone = matchMedia("(max-width: 767px)");
phone.addEventListener("change", drawList);
document.addEventListener("visibilitychange", drawList);
let frame = null;
function drawList() {
  drawNext();
  drawPlace();
  if (frame != null || document.hidden || (phone.matches && document.body.dataset.view !== "list")) return;
  frame = requestAnimationFrame(() => {
    frame = null;
    whenStill(paintList);
  });
}

// Sessions at work change many times a second, and each paint after a change
// reads every row again: two a second are enough, as on the Romacs board.
const PACE = 500;
let pace = 0, pacedAt = 0;
function drawPaced() {
  pace ||= setTimeout(() => { pace = 0; pacedAt = Date.now(); drawList(); }, Math.max(0, pacedAt + PACE - Date.now()));
}

// From one session that needs you to the next, without the inbox between.
let next = null;
function drawNext() {
  const waiting = open ? needsYou(rows.values(), isUnread).filter(row => row.id !== open.id) : [];
  next = waiting[0];
  $("next").hidden = !next;
  $("next-count").textContent = waiting.length || "";
  $("next").title = next ? `Next that needs you: ${titleOf(next)}` : "";
}

// In the place of this one, so that back still leads to the inbox.
function visitNext() {
  if (!next) return;
  window.history.replaceState({...window.history.state, id: next.id}, "");
  follow(next.id);
}

function errorBox(headline, detail, onRetry) {
  const box = el("div", "empty empty-error");
  box.append(el("p", null, headline));
  if (detail) box.append(el("p", "empty-detail", detail));
  const retry = el("button", "btn", "Retry");
  retry.onclick = onRetry;
  box.append(retry);
  return box;
}

const inbox = makeInbox($("rows"), {visit, settle, settleFinished, rowActions, redraw: drawList, isPinned, isUnread});

let finished = [];
function paintList() {
  if (rows.size || list.status !== "loading") finishLaunch();
  finished = inbox.render(index ??= indexRows(rows), {query, settledView, current: open?.id});
  if (rows.size) return;
  if (list.status === "error") $("rows").replaceChildren(errorBox("Could not load sessions.", list.error, watch));
  if (list.status === "loading") $("rows").replaceChildren(el("p", "empty", "Loading sessions…"));
}

function settleFinished() {
  const sweep = finished.slice();
  actions(`Settle ${sweep.length} finished sessions?`,
    "Finished sessions leave the inbox for Settled. Those unread, pinned, at work or waiting on you stay.",
    [[`Settle ${sweep.length}`, () => settleAll(sweep), true]]);
}

async function settleAll(confirmed) {
  // One that took up work or a question since the sheet opened stays, which
  // only a list that is up to date can tell.
  if (list.status !== "ready" || heldRows || document.body.dataset.connection !== "open") {
    return notice("Nothing settled: the inbox is still catching up. Try again.");
  }
  paintList();
  const eligible = new Set(finished.map(row => row.id));
  const sweep = confirmed.filter(row => eligible.has(row.id));
  const results = await Promise.allSettled(sweep.map(row => client.command("agents/settle", {id: row.id, on: true})));
  const failed = results.filter(r => r.status === "rejected" || r.value.state !== "applied").length;
  notice(failed ? `Settled ${sweep.length - failed}; ${failed} could not be.` : `Settled ${sweep.length}.`);
}

/* The Settled section, as the Romacs board shows it: a history step, so
   back returns to the active list. */
function toggleSettled() {
  if (settledView) return window.history.back();
  window.history.pushState({...window.history.state, settled: true}, "");
  settledView = true;
  drawList();
  scrollTo(0, 0);
}

/* Settling: hiding a thread in Settled until brought back, as the Romacs board's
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
  const unread = isUnread(row);
  actions(titleOf(row), detail, [
    ["Rename", () => openRename(row)],
    ...(row.parent || !on ? [] : [[unread ? "Mark read" : "Mark unread", () => { (unread ? markRead : markUnread)(row); drawList(); }]]),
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
   came from: the inbox, or the session before. */
function visit(id) {
  if (open && open.id === id) return;
  const depth = (window.history.state && window.history.state.depth || 0) + 1;
  window.history.pushState({id, depth, settled: settledView}, "");
  follow(id);
}

function showInbox() {
  leaveSession();
  document.body.dataset.view = "list";
  // At once: the browser puts back the place in the list, which must be there.
  paintList();
  scrollTo(0, 0);
}

addEventListener("popstate", event => {
  for (const dialog of document.querySelectorAll("dialog[open]")) dialog.close();
  const state = event.state || {};
  settledView = !!state.settled;
  if (state.draft) draft();
  else if (!state.id) showInbox();
  else if (open && open.id === state.id) drawList();
  else follow(state.id);
});

async function follow(id, retry = true) {
  invalidate();
  const previous = open?.id === id ? open : null;
  // Reconnecting, keep what is read and the place in it: only news is fetched.
  if (previous && retry) previous.remember(recent, readingPosition());
  if (!previous) {
    leaveSession();
    narrow(false);
    $("message").value = readDraft(id);
    selectedSkills = draftSkills(id, $("message").value);
  }
  const saved = recent.get(id);
  const session = new Session(id, rows.get(id), (change, events) => {
    if (open === session) sessionChanged(change, events);
  });
  session.draft = previous?.draft;
  session.read = previous?.read;
  open = session;
  document.body.dataset.view = "thread";
  $("earlier").hidden = true;
  drawHeader();
  drawPending();
  drawQueue();
  drawList();
  if (!previous && saved) {
    drawTranscript(saved.history);
    offerEarlier(saved.history.from, false);
    restorePosition(saved.top);
  }
  threadStatus(saved || previous?.complete ? null : el("p", "empty loading", "Loading conversation…"));
  try {
    const result = await session.start(client, previous, recent);
    if (open !== session) return;
    if (result === "reset") {
      recent.delete(id);
      if (retry) return follow(id, false);
      throw new Error("Session history changed again. Reopen to refresh.");
    }
    threadStatus(null);
    markOpenRead();
    if (saved && session.reused === saved.history && session.units.length === saved.history.units.length) {
      renderActivity(session, rows);
      offerEarlier(session.from);
      return;
    }
    const top = session.resumed ? readingPosition() : null;
    redraw();
    restorePosition(top);
  } catch (err) {
    if (open !== session) return;
    threadStatus(errorBox("Could not load session.", err.message, () => follow(id)));
  }
}

// What the transcript waits on, or why it could not come: one at a time.
function threadStatus(node) {
  $("thread-status").replaceChildren(...(node ? [node] : []));
}

function offerEarlier(from, ready = true) {
  $("earlier").hidden = from == null;
  $("earlier").disabled = !ready;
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
  else if (history.seq && !history.units.length) chat.note({}, "Romacs sent no history for this session.");
  for (const unit of history.units) for (const event of unit.events) chat.draw(event);
  if (chat.stream) chat.flushNow(chat.stream);
  drawNarrow();
}

function redraw() {
  drawTranscript(open);
  offerEarlier(open.from);
  renderActivity(open, rows);
}

// The open session's project, as the inbox names it.
const placeOf = row => projectLabels([...rows.values(), row]).get(projectOf(row));

// Another session's project can change how this one's is named.
function drawPlace() {
  const row = open && (open.row || rows.get(open.id)), shown = $("meta").querySelector(".place");
  if (row && shown && shown.textContent !== placeOf(row)) drawMeta();
}

function drawMeta() {
  const row = open && (open.row || rows.get(open.id));
  $("title").textContent = row ? titleOf(row) : "";
  const meta = [];
  if (row) {
    const [word] = stateOf(row);
    const status = outstanding && row.key === "completed" ? "Turn completed" : word;
    const state = el("span", null, status);
    if (row.activity && row.key !== "working") {   // at work, the transcript shows its call
      state.title = row.activity;
      state.append(el("span", "detail", ": " + activityOf(row)));
    }
    const project = placeOf(row);
    if (project) {
      const where = el("span", "place", project);
      where.dataset.hue = hueOf(project);
      meta.push(where, el("span", "sep", "·"));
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
  drawNow(row);
}

// Under its last words while it works: a call that runs has its own line.
function drawNow(row) {
  const now = $("now"), doing = row?.key === "working" ? "thinking" : "";
  if (now.textContent === doing) return;
  now.hidden = !doing;
  now.replaceChildren(...(doing ? [dot(row), doing] : []));
  followLatest();
}

// Read is what was on screen: the turns that came, in a transcript that
// showed whole.  Each counts once, so one marked unread here stays unread.
function markOpenRead() {
  if (!open?.row || !open.complete || document.hidden || $("events").classList.contains("narrowed")) return;
  const shown = Math.min(open.row.done_seq || 0, open.seq);
  if (open.read >= shown) return;
  open.read = shown;
  if (markRead(open.row, shown)) drawList();
}

let composerRow;
function drawHeader() {
  const row = open.row || rows.get(open.id);
  if (["cwd", "harness", "provider", "model", "effort"].some(key => row?.[key] !== composerRow?.[key])) {
    invalidate();
  }
  composerRow = row;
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
    return drawPaced();
  }
  if (open && params.session === open.id && open.notify(method, params) === "reset") follow(open.id);
}

function refreshActivity(changed = []) {
  if (!open) return;
  const row = changed.find(item => item.id === open.id);
  if (row) {
    open.updateRow(row);
    drawHeader();
    markOpenRead();
  } else renderActivity(open, rows);
}

function sessionChanged(change, events) {
  switch (change) {
    case "ready":
      drawHeader();
      drawPending();
      return drawQueue();
    case "events": {
      for (const event of events) chat.draw(event);
      chat.paintSoon();
      drawNarrow();
      if (!pinned) $("latest").dataset.news = "true";
      // Streaming text changes neither the worker roster nor its jump targets.
      if (events.some(e => e.type !== "delta" && e.type !== "thinking" && e.type !== "tool-output")) {
        renderActivity(open, rows);
      }
      return markOpenRead();
    }
    case "row":
      applyRows([open.row]);
      drawHeader();
      markOpenRead();
      return drawPaced();
    case "pending": return drawPending();
    case "queue": return drawQueue();
  }
}

/* Pending requests: what the session waits on, with its choices. */
const renderPending = pendingView($("pending"), answer);

function drawPending() {
  renderPending(open);
  if (!open?.pending.size) delete $("composer").dataset.writing;
}

async function answer(sessionId, request, choice, answers) {
  try {
    await client.command("agents/answer", buildAnswerPayload(sessionId, request, choice, answers));
    return true;
  } catch (err) {
    notice(err.kind === "request-gone" ? "Already answered." : err.message);
    return false;
  }
}

/* The queue: messages waiting for the turn, as the chat's composer shows them. */
function drawQueue() {
  const items = (open ? open.queue : []).map(item => el("div", "queued", `» ${item.text}`));
  $("queue").replaceChildren(...items);
}

/* The composer */
const working = () => open?.row?.key === "working";   // a turn runs, to interrupt
function composerCompletion(prefix, tray, target, effort) {
  const field = name => $(prefix + name);
  return initCompletion({
    input: field("message"), client, notice,
    context() {
      const session = canComplete && target();
      if (!session) return null;
      const pickers = field("model").hidden ? ["attach"] : ["model", "effort", "attach"];
      const {images, text} = messageParts("", tray.paths(), session.id != null);
      const uploading = tray.uploading();
      return {...session, pickers, hasNativeImages: uploading || !!images, appendsText: uploading || !!text};
    },
    skill(name) {
      if (prefix || !open || selectedSkills.includes(name)) return;
      selectedSkills = [...selectedSkills, name];
      writeDraft(open.id, field("message").value, selectedSkills);
    },
    picker(name) {
      if (name === "attach") field("attach").click();
      if (name === "model" || name === "effort") {
        field("model").click();
        if (name === "effort") effort.focus();
      }
    },
  });
}

const tray = composerTray("", () => { invalidate(); drawComposer(); }, notice);
const invalidate = composerCompletion("", tray, () => open && {id: open.id}, $("switch-effort"));

function hasDraftContent() {
  return Boolean($("message").value.trim() || tray.paths().length);
}

function drawComposer() {
  drawModel();
  const busy = Boolean(open?.draft?.sending || tray.uploading());
  const stop = working() && !hasDraftContent() && !busy;
  $("send").dataset.mode = stop ? "stop" : "send";
  $("send").disabled = busy;
  $("send").setAttribute("aria-label", stop ? "Interrupt the turn" : "Send");
}

// A restored draft has its text but the new peer has no skill inventory.
async function prepareSkills(session, names) {
  const deadline = Date.now() + 15000;
  for (const name of names) {
    const params = {id: session.id, trigger: "$", query: name.slice(1)};
    for (let delay = 150; ; delay = Math.min(1200, delay * 2)) {
      if (open !== session) return;
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error("Skill discovery timed out");
      const result = await client.request("agents/complete", params, Math.min(5000, remaining));
      if (result.error) throw new Error(result.error);
      if (!result.pending) {
        if (!result.items.some(item => item.text === name)) throw new Error("Skill unavailable: " + name);
        break;
      }
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
}

async function submit(mode = "now") {
  if (!open || open.draft?.sending || tray.uploading()) return;
  const text = $("message").value;
  const paths = tray.paths();
  if (!text.trim() && !paths.length) {
    if (working()) return interrupt();
    return;
  }
  invalidate();
  const key = JSON.stringify([text, paths]);
  const attempt = open.draft && open.draft.key === key ? open.draft : (open.draft = {key, id: uuid()});
  attempt.sending = true;
  $("send").disabled = true;
  try {
    const params = {id: open.id, mode, draftId: attempt.id, ...messageParts(text, paths)};
    const skills = retainedSkills(selectedSkills, text);
    if (canComplete && composerRow?.harness !== "codex" && skills.length) {
      const session = open;
      await prepareSkills(session, skills);
      if (open !== session || open.draft !== attempt) return;
    }
    const result = await client.command("agents/send", params);
    if (result.state === "written" || result.state === "queued" || result.state === "recorded") {
      clearDraft(params.id, text);
      if (open?.id !== params.id) return;
      if ($("message").value === text) {
        $("message").value = "";
        selectedSkills = [];
      }
      if (open.draft !== attempt) return;
      tray.removeSent(paths);
      open.draft = null;
      toEnd();
    } else {
      if (open?.draft !== attempt) return;
      notice("Romacs could not confirm the message. Send again: it goes only once.");
    }
  } catch (err) {
    if (open?.draft !== attempt) return;
    notice(err.kind === "not-live" ? "This session isn't running in Romacs." : err.kind === "draft-conflict"
      ? "That draft changed: send again." : `Not sent: ${err.message}`);
    if (err.kind === "draft-conflict") open.draft = null;
  } finally {
    attempt.sending = false;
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
  $("ended").hidden = row?.key !== "ended";
  if (!row) return;
  const parts = [el("span", "name", modelLabel(row.provider, row.model))];
  if (providerOf(row)) parts.unshift(el("span", "provider", providerOf(row)));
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
const newChat = makeDraft({client, rows, isPinned, notice, composerCompletion, started: id => {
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
  drawPending();
  renderActivity(null, rows);
  tray.clear();
  chat.reset();
  drawNarrow();
  threadStatus(null);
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

/* Narrowing the transcript to what sessions say to each other */
function narrow(on = !$("events").classList.contains("narrowed")) {
  $("events").classList.toggle("narrowed", on);
  $("narrow").setAttribute("aria-pressed", String(on));
  drawNarrow();
  markOpenRead();
  if (open) toEnd();
}

function drawNarrow() {
  const on = $("events").classList.contains("narrowed");
  $("narrow").hidden = !on && !chat.messages;
  $("narrow-count").textContent = chat.messages;
  $("narrowed").hidden = !on;
  $("narrowed-count").textContent = `${chat.messages} message${chat.messages === 1 ? "" : "s"} between agents`;
}
$("narrow").onclick = () => narrow();
$("widen").onclick = () => narrow(false);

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
const toEnd = () => { scroller.scrollTop = scroller.scrollHeight; setPinned(true); };
const below = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
// Null at the end, even while a hidden page has yet to scroll to it.
const readingPosition = () => pinned ? null : scroller.scrollTop;
function restorePosition(top) {
  scroller.scrollTop = top ?? scroller.scrollHeight;
  setPinned(top == null || below() <= 2);
}
// Whether the reader is at the end, so new words keep it in view. Scrolling
// up at all leaves it, and a reply outgrowing the last scroll does not.
let pinned = true, lastTop = 0;
function setPinned(on) {
  pinned = on;
  lastTop = scroller.scrollTop;
  $("latest").hidden = on;
  if (on) delete $("latest").dataset.news;
}
scroller.addEventListener("scroll", () => {
  setPinned(scroller.scrollTop < lastTop ? below() <= 2 : pinned || below() < 120);
}, {passive: true});
// Opening a row at the end grows it past the screen: that is reading, too.
$("events").addEventListener("click", () => setPinned(below() <= 2));
$("latest").onclick = toEnd;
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
  markOpenRead();
  inbox.refreshTimes();
  client.wake();
  if (list.status === "error") watch();
});
addEventListener("online", () => client.wake());
let today = new Date().getDate();
setInterval(() => {
  if (document.hidden) return;
  inbox.refreshTimes();
  if (today !== new Date().getDate()) { today = new Date().getDate(); drawList(); }
}, 30000);
watchSeen(drawList);

// The arrow goes to the inbox, back past every session opened since.
const toInbox = () => {
  const depth = window.history.state && window.history.state.depth;
  if (depth) window.history.go(-depth); else showInbox();
};
$("back").onclick = toInbox;
$("draft-back").onclick = toInbox;
$("earlier").onclick = () => earlier().catch(err => notice(err.message));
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
  if (open) {
    selectedSkills = retainedSkills(selectedSkills, $("message").value);
    writeDraft(open.id, $("message").value, selectedSkills);
  }
  drawComposer();
};
initQuote();
$("message").onkeydown = event => {
  if (!event.defaultPrevented && !event.isComposing && event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); submit(); }
};
$("new").onclick = () => newSession();
$("next").onclick = visitNext;
$("settled").onclick = toggleSettled;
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
function startHere() {
  const row = open && (open.row || rows.get(open.id));
  newSession(row && {cwd: row.cwd, provider: row.provider, model: row.model, effort: row.effort});
}
$("start-here").onclick = startHere;
// A question holds the phone's one place to write, until you want the other;
// it has it back when you turn to it, or when nothing waits.
$("write").onclick = () => { $("composer").dataset.writing = ""; $("message").focus(); };
$("pending").addEventListener("focusin", () => { delete $("composer").dataset.writing; });
$("switch-new").onclick = () => { $("switch").close(); startHere(); };

initLightbox();
initSearch({field: $("query"), list: $("rows"), paint: paintList,
  search(text) { query = text.trim(); drawList(); }});

drawList();
initCommands({rows, visit, isUnread, current: () => open?.id, inbox: toInbox, latest: toEnd});
