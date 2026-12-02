"use strict";
const el = id => document.getElementById(id);
const stamp = t => t ? new Date(t * 1000).toISOString().replace("T"," ").replace(/\.\d+Z$/, " UTC") : "Time unavailable";
let offset = 0, query = "", current = "", revision = 0, busy = false, submission = null, before = null, expanded = false;

async function request(path, data) {
  const response = await fetch(path, {method:"POST", headers:{"Content-Type":"application/json",
    "X-Romacs-CSRF":document.querySelector('meta[name=csrf]').content}, body:JSON.stringify(data)});
  if (!response.ok) throw Error("Request unconfirmed (" + response.status + "). Refresh before retrying.");
  return response.json();
}
function node(tag, text) {
  const item = document.createElement(tag);
  item.textContent = text;
  return item;
}
async function showList() {
  const version = ++revision;
  current = "";
  el("thread").hidden = true;
  el("list").hidden = false;
  el("notice").textContent = "Loading…";
  const data = await request("/list",{query,offset});
  if (version !== revision) return;
  el("rows").replaceChildren();
  for (const [id,title,state,t,parent,live] of data.rows) {
    const link = node("button",title || "Untitled session");
    link.className = "row";
    link.append(node("small",[live ? state : "History",parent ? "Delegated" : "Root",stamp(t)].join(" · ")));
    link.onclick = run(() => openThread(id));
    el("rows").append(link);
  }
  el("prev").disabled = offset === 0;
  el("next").disabled = !data.more;
  el("notice").textContent = data.rows.length ? "" : "No matching sessions.";
}
async function openThread(id, older = false) {
  const previousHeight = document.documentElement.scrollHeight;
  const previousPosition = scrollY;
  const fresh = current !== id;
  const follow = fresh || previousHeight - scrollY - innerHeight < 100;
  const version = ++revision;
  const data = await request("/detail",{id,before:older ? before : null});
  if (version !== revision) return;
  if (current !== id) el("message").value = "";
  current = id;
  el("list").hidden = true;
  el("thread").hidden = false;
  el("title").textContent = data.row[1] || "Untitled session";
  el("meta").textContent = [data.row[2],stamp(data.row[3]),data.live ? "In Romacs" : "History"].join(" · ");
  const incoming = document.createDocumentFragment();
  if (fresh) expanded = false;
  if (older) expanded = true;
  before = data.older;
  el("older").hidden = before === null;
  for (const [role,t,text] of data.events) {
    const item = node("article","");
    item.append(node("small",(role === "input" ? "User" : "Agent") + " · " + stamp(t)),node("p",text));
    incoming.append(item);
  }
  if (older) {
    el("events").prepend(incoming);
    scrollTo(0, previousPosition + document.documentElement.scrollHeight - previousHeight);
  } else {
    expanded = false;
    if (!data.events.length) incoming.append(node("p","No recent conversation text."));
    el("events").replaceChildren(incoming);
    if (follow) scrollTo(0, document.documentElement.scrollHeight);
  }
  el("composer").hidden = !data.canSend;
  el("notice").textContent = "";
}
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
  busy = true;
  el("send").disabled = true;
  try {
    await request("/send", submission);
    submission = null;
    if (el("message").value === message) el("message").value = "";
    let status = "Accepted by Romacs. Delivery may be queued.";
    try { await openThread(current); }
    catch { status += " Thread refresh failed."; }
    el("notice").textContent = status;
  } finally {
    busy = false;
    el("send").disabled = false;
  }
}
el("search").onsubmit = run(() => {query=el("query").value;offset=0;return showList();});
el("prev").onclick = run(() => {offset=Math.max(0,offset-40);return showList();});
el("next").onclick = run(() => {offset+=40;return showList();});
el("back").onclick = run(showList);
el("refresh").onclick = run(() => openThread(current));
el("composer").onsubmit = run(submit);
run(showList)();

el("older").onclick = run(() => openThread(current,true));
setInterval(() => {
  if (!busy && current && !expanded && !document.hidden &&
      document.documentElement.scrollHeight - scrollY - innerHeight < 100) {
    openThread(current).catch(() => {});
  }
}, 12000);

let createRequestId;
el("new").onclick = run(async () => {
  if (!window.confirm("Start a Romacs session in your home directory with the default provider?")) return;
  busy = true;
  revision++;
  el("new").disabled = true;
  createRequestId ??= crypto.randomUUID();
  try {
    const session = await request("/new", {requestId:createRequestId});
    createRequestId = null;
    query = "";
    offset = 0;
    el("query").value = "";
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
});
