"use strict";
const el = id => document.getElementById(id);
const PAGE = 40;
let offset = 0, query = "", current = "", listVersion = 0, threadVersion = 0;
let busy = false, submission = null, before = null, expanded = false, createRequestId;
/* Sent messages Romacs has accepted but not yet saved, per session. Each is
   dropped once a turn newer than the one saved before it was sent appears. */
const pending = new Map();
let newest = 0;

/* Formatting */
const stamp = t => t ? new Date(t * 1000).toLocaleString([], {month:"short", day:"numeric", hour:"2-digit", minute:"2-digit"}) : "Time unavailable";
function ago(t) {
  if (!t) return "";
  const s = Math.max(0, Date.now() / 1000 - t);
  if (s < 60) return "now";
  if (s < 3600) return Math.floor(s / 60) + "m";
  if (s < 86400) return Math.floor(s / 3600) + "h";
  if (s < 7 * 86400) return Math.floor(s / 86400) + "d";
  return new Date(t * 1000).toLocaleDateString([], {month:"short", day:"numeric"});
}
const stateOf = (state, live) => live ? state : "history";

/* DOM */
function node(tag, text, className) {
  const item = document.createElement(tag);
  item.textContent = text;
  if (className) item.className = className;
  return item;
}
function dot(state) {
  const item = node("span", "", "dot");
  item.dataset.state = state;
  return item;
}
function setView(view) {
  document.body.dataset.view = view;
}
function markActive() {
  for (const row of el("rows").children) {
    if (row.dataset.id === current) row.setAttribute("aria-current", "true");
    else row.removeAttribute("aria-current");
  }
}

async function request(path, data) {
  const response = await fetch(path, {method:"POST", headers:{"Content-Type":"application/json",
    "X-Romacs-CSRF":document.querySelector('meta[name=csrf]').content}, body:JSON.stringify(data)});
  if (!response.ok) throw Error("Request unconfirmed (" + response.status + "). Refresh before retrying.");
  return response.json();
}

/* Session list */
async function loadList() {
  const version = ++listVersion;
  const data = await request("/list", {query, offset});
  if (version !== listVersion) return;
  const rows = data.rows.map(([id, title, state, t, parent, live]) => {
    const row = node("button", "", "row");
    row.type = "button";
    row.dataset.id = id;
    const when = node("time", ago(t), "row-time");
    if (t) when.title = stamp(t);
    const name = node("span", title || "Untitled session", "row-title");
    row.title = (title || "Untitled session") + " · " + stateOf(state, live);
    row.append(dot(stateOf(state, live)), name);
    if (parent) row.append(node("span", "sub", "tag"));
    row.append(when);
    row.onclick = run(() => openThread(id));
    return row;
  });
  if (!rows.length) rows.push(node("p", "No matching sessions.", "empty"));
  el("rows").replaceChildren(...rows);
  markActive();
  el("prev").disabled = offset === 0;
  el("next").disabled = !data.more;
}
async function showList() {
  threadVersion++;
  current = "";
  setView("list");
  markActive();
  scrollTo(0, 0);
  await loadList();
}

/* Thread */
async function openThread(id, older = false) {
  const previousHeight = document.documentElement.scrollHeight;
  const previousPosition = scrollY;
  const fresh = current !== id;
  const follow = fresh || previousHeight - scrollY - innerHeight < 100;
  const version = ++threadVersion;
  const data = await request("/detail", {id, before:older ? before : null});
  if (version !== threadVersion) return;
  if (current !== id) el("message").value = "";
  current = id;
  setView("thread");
  markActive();
  const [, title, state, t] = data.row;
  el("title").textContent = title || "Untitled session";
  el("meta").replaceChildren(dot(stateOf(state, data.live)),
    node("span", stateOf(state, data.live)), node("span", "·", "sep"), node("span", ago(t) ? ago(t) + " ago" : ""));
  if (fresh) expanded = false;
  if (older) expanded = true;
  before = data.older;
  el("older").hidden = before === null;
  const incoming = document.createDocumentFragment();
  if (!older) {
    newest = Math.max(0, ...data.events.map(event => event[1] || 0));
    const waiting = (pending.get(id) || []).filter(item => newest <= item.after);
    if (waiting.length) pending.set(id, waiting); else pending.delete(id);
  }
  for (const [role, time, text] of data.events) {
    const item = node("article", "", role === "input" ? "msg user" : "msg agent");
    item.append(node("p", text), node("time", stamp(time)));
    incoming.append(item);
  }
  if (older) {
    el("events").prepend(incoming);
    scrollTo(0, previousPosition + document.documentElement.scrollHeight - previousHeight);
  } else {
    expanded = false;
    if (!incoming.childNodes.length && !pending.has(id)) incoming.append(node("p", "No recent conversation text.", "empty"));
    el("events").replaceChildren(incoming);
    renderPending();
    if (follow) scrollTo(0, document.documentElement.scrollHeight);
  }
  el("composer").hidden = !data.canSend;
  el("notice").textContent = "";
}

/* Pending bubbles always sit after the persisted events of the open thread. */
function renderPending() {
  for (const bubble of el("events").querySelectorAll(".pending")) bubble.remove();
  for (const item of pending.get(current) || []) {
    const bubble = node("article", "", "msg user pending");
    bubble.append(node("p", item.text), node("time", item.sent ? "Sent · appears here once Romacs saves the turn" : "Sending…"));
    el("events").append(bubble);
  }
}

/* Actions */
function run(fn) {
  return async event => {
    event?.preventDefault();
    if (busy) return;
    try { await fn(); } catch (err) { el("notice").textContent = err.message; }
  };
}
async function submit() {
  const message = el("message").value;
  if (!message.trim()) return;
  if (!submission || submission.id !== current || submission.message !== message) {
    submission = {id:current, message, requestId:crypto.randomUUID()};
  }
  const id = current, item = {text:message, after:newest, sent:false};
  pending.set(id, [...(pending.get(id) || []), item]);
  el("message").value = "";
  el("events").querySelector(":scope > .empty")?.remove();
  renderPending();
  scrollTo(0, document.documentElement.scrollHeight);
  busy = true;
  el("send").disabled = true;
  try {
    await request("/send", submission);
    submission = null;
    item.sent = true;
  } catch (err) {
    const rest = (pending.get(id) || []).filter(other => other !== item);
    if (rest.length) pending.set(id, rest); else pending.delete(id);
    if (!el("message").value) el("message").value = message;
    throw err;
  } finally {
    busy = false;
    el("send").disabled = false;
    if (current === id) renderPending();
  }
  if (current === id) openThread(id).catch(() => {});
  loadList().catch(() => {});
}
async function createSession() {
  if (!window.confirm("Start a Romacs session in your home directory with the default provider?")) return;
  busy = true;
  threadVersion++;
  el("new").disabled = true;
  createRequestId ??= crypto.randomUUID();
  try {
    const session = await request("/new", {requestId:createRequestId});
    createRequestId = null;
    query = "";
    offset = 0;
    el("query").value = "";
    loadList().catch(() => {});
    try {
      await openThread(session.id);
    } catch {
      await showList().catch(() => {});
      el("notice").textContent = "Session created. The thread could not be opened.";
    }
  } catch {
    el("notice").textContent = "Creation unconfirmed. Refresh the session list before trying again.";
  } finally {
    el("new").disabled = false;
    busy = false;
  }
}

el("search").onsubmit = run(() => { query = el("query").value; offset = 0; return loadList(); });
el("prev").onclick = run(() => { offset = Math.max(0, offset - PAGE); return loadList(); });
el("next").onclick = run(() => { offset += PAGE; return loadList(); });
el("back").onclick = run(showList);
el("refresh").onclick = run(() => openThread(current));
el("older").onclick = run(() => openThread(current, true));
el("composer").onsubmit = run(submit);
el("new").onclick = run(createSession);
el("message").onkeydown = event => {
  if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) el("composer").requestSubmit();
};

/* Keep the latest message in view when the page resizes, as it does when
   the phone keyboard opens or the composer grows. */
const nearBottom = () => document.documentElement.scrollHeight - scrollY - innerHeight < 100;
let pinned = true;
addEventListener("scroll", () => { pinned = nearBottom(); }, {passive:true});
new ResizeObserver(() => {
  if (current && pinned) scrollTo(0, document.documentElement.scrollHeight);
}).observe(document.documentElement);
addEventListener("resize", () => {
  if (current && pinned) scrollTo(0, document.documentElement.scrollHeight);
});

setInterval(() => {
  if (busy || document.hidden) return;
  loadList().catch(() => {});
  if (current && !expanded && document.documentElement.scrollHeight - scrollY - innerHeight < 100) {
    openThread(current).catch(() => {});
  }
}, 12000);

run(showList)();
