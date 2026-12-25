// The inbox: draws what list.js sorted.  Every entry has one shape: where
// it belongs, its model, why it needs you and since when; what it is; what
// it says.

import {$, el} from "./dom.js";
import {PAGE, kindOf, isSettled, buildListView} from "./list.js";
import {aboutOf, plural, statusOf, timeOf, titleOf, whyOf} from "./entry.js";
import {hueOf} from "./hues.js";
import {modelLabel} from "./models.js";
import {swipeable} from "./swipe.js";

// A session's mark: its state as a glyph and a colour, both the stylesheet's.
export function dot(row, kind = kindOf(row)) {
  const node = el("span", "dot");
  node.dataset.kind = kind;
  return node;
}

function svgIcon(id) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", `#${id}`);
  svg.append(use);
  return svg;
}

function settleButton(row, settle) {
  const on = !isSettled(row);
  const button = el("button", "settle-btn");
  button.dataset.action = on ? "settle" : "restore";
  button.setAttribute("aria-label", on ? "Settle session" : "Bring back session");
  button.title = on ? "Settle" : "Bring back";
  button.append(svgIcon(on ? "i-check" : "i-undo"));
  button.onclick = event => { event.stopPropagation(); settle(row.id, on); };
  return button;
}

function foldButton(row, kids, unfolded, fold) {
  const toggle = el("button", "count", `${plural(kids, "worker", "workers")} ${unfolded ? "▾" : "▸"}`);
  toggle.setAttribute("aria-expanded", String(unfolded));
  toggle.setAttribute("aria-label", `${unfolded ? "Hide" : "Show"} ${plural(kids, "worker", "workers")}`);
  toggle.onclick = event => {
    event.stopPropagation();
    fold(row.id, !unfolded);
  };
  return toggle;
}

// What is done with is put away under its own heading.
function headingNode({heading, count, finished}, settleFinished) {
  const node = el("div", "section");
  node.dataset.section = heading;
  node.append(el("h3", null, heading), el("span", "held", count && count !== finished ? String(count) : ""));
  if (finished) {
    const button = el("button", "btn quiet", `Settle ${finished}`);
    button.id = "settle-finished";
    button.type = "button";
    button.onclick = settleFinished;
    node.append(button);
  }
  return node;
}

function rowNode({row, project, projectLabel, model, depth, kidCount, asking, unfolded, context, current, pinned, unread},
                 {visit, settle, rowActions, fold}) {
  const node = el("div", depth ? "row child" : "row");
  const kind = asking ? "you" : kindOf(row), title = titleOf(row), status = statusOf(row, asking);
  node.dataset.id = row.id;
  node.style.setProperty("--depth", Math.min(depth, 3));
  if (current) node.setAttribute("aria-current", "true");
  if (unread) node.classList.add("unread");
  if (kind === "you" || kind === "failed" || unread) node.dataset.needs = kind === "you" || kind === "failed" ? kind : "reply";
  if (context) node.classList.add("context");
  node.title = [title, project, model, status].filter(Boolean).join(" · ");

  const body = el("button", "row-body"), top = el("span", "row-top"), where = el("span", "row-project", projectLabel);
  where.dataset.hue = hueOf(projectLabel);
  if (pinned) top.append(el("span", "pin", "📌"));
  top.append(where, el("span", "row-model", model), el("span", "row-why", whyOf(row, {asking, unread})), el("span", "row-time", timeOf(row)));
  body.append(top, el("span", "row-title", title), el("span", "row-state", aboutOf(row, asking)));

  node.append(dot(row, kind), body);
  if (kidCount && !context) node.append(foldButton(row, kidCount, unfolded, fold));
  // Beside "approve" a tick would read as the answer.
  if (!depth && !context && kind !== "you") node.append(settleButton(row, settle));
  node.onclick = () => visit(row.id);
  const showActions = () => rowActions(row, project + " · " + status);
  node.addEventListener("contextmenu", showActions);
  const on = !isSettled(row);
  return swipeable(node, {label: on ? "Settle" : "Bring back", act: () => settle(row.id, on), hold: showActions});
}

function drawControls({needs, activeCount, settledCount}, {query, settledView}) {
  $("list-label").textContent = query ? `${activeCount} match${activeCount === 1 ? "" : "es"}` : settledView ? "Settled" : "Inbox";
  $("needs").textContent = needs ? `${needs} need${needs === 1 ? "s" : ""} you` : "";
  $("settled").textContent = settledView ? "‹ Inbox" : `Settled ${settledCount}`;
  $("settled").hidden = !settledView && !settledCount;
}

// What the inbox can be narrowed to: what is done with, a project, or both.
// A tap narrows it, another widens it again.
function drawFilters({projects, project}, done, choose) {
  const bar = $("project-bar");
  const said = JSON.stringify([projects, project, done]);
  bar.hidden = !projects.length;
  if (bar.dataset.said === said) return;
  bar.dataset.said = said;
  const focused = document.activeElement, place = [...bar.children].indexOf(focused);
  const filter = (name, pressed, narrowed) => {
    const button = el("button", "project");
    button.append(el("span", "name", name));
    button.type = "button";
    button.setAttribute("aria-pressed", String(pressed));
    button.onclick = () => choose(narrowed);
    return button;
  };
  const buttons = [
    filter("All", !project && !done, {only: null, done: false}),
    filter("Done", done, {only: project, done: !done}),
  ];
  for (const {name, needs} of projects.length > 1 ? projects : []) {
    const button = filter(name, name === project, {only: name === project ? null : name, done});
    button.dataset.project = name;
    button.dataset.hue = hueOf(name);
    if (needs) button.append(el("span", "needs", String(needs)));
    buttons.push(button);
  }
  bar.replaceChildren(...buttons);
  if (place < 0) return;
  const {project: whose} = focused.dataset;   // projects change places, All and Done do not
  (whose ? buttons.find(({dataset}) => dataset.project === whose) ?? buttons[0] : buttons[place]).focus();
}

function emptyMessage({query, settledView, whole, done}, {settledCount, project}) {
  if (!whole) return "Catching up…";
  if (query) return "No matching sessions.";
  if (settledView) return "Nothing is settled.";
  if (done) return project ? `No done sessions in ${project}.` : "No done sessions.";
  return settledCount ? "Inbox zero: all settled." : "No sessions.";
}

// The relay replaces changed rows. A row can also change appearance because
// of its siblings (labels, folds), selection, or device-local pins.
function reusable(previous, item) {
  return previous && !previous.node.classList.contains("gone")
    && Object.keys(item).every(key => previous.item[key] === item[key]);
}

// The entry at PLACE, or the nearest: a heading is no stop.
const rowNear = (entries, place) =>
  entries.slice(place).find(entry => entry.item.row) ?? entries.findLast(entry => entry.item.row);

const focusRow = entry => entry?.node.querySelector("button")?.focus({preventScroll: true});

function placeRows(root, previous, next) {
  const focused = document.activeElement;
  const id = focused?.closest("#rows .row")?.dataset.id;
  const place = [...previous.keys()].indexOf(id);
  if (!previous.size) root.replaceChildren();
  for (const [key, {node}] of previous) {
    if (node !== next.get(key)?.node) node.remove();
  }
  let cursor = root.firstChild;
  for (const {node} of next.values()) {
    if (node === cursor) cursor = cursor.nextSibling;
    else root.insertBefore(node, cursor);
  }
  if (id && document.activeElement !== focused && focused.classList.length) {
    const same = next.get(id)?.node.querySelector("." + focused.classList[0]);
    // A row that left hands the focus to the one now in its place.
    if (same) same.focus({preventScroll: true});
    else focusRow(next.get(id) ?? rowNear([...next.values()], place));
  }
}

// A search draws its best matches first: rows cost more than the filtering,
// and each letter replaces them.
const SEARCH_PAGE = 30;

export function makeInbox(root, {visit, settle, settleFinished, rowActions, redraw, isPinned, isUnread}) {
  const folds = new Set();
  const isOpen = row => folds.has(row.id);
  function fold(id, expanded) {
    if (expanded) folds.add(id); else folds.delete(id);
    redraw();
  }
  const actions = {visit, settle, rowActions, fold};
  let visible = new Map();
  // How far each list is shown: a search's from its first page again.
  const limits = new Map();
  let searched = "", listed, only = null, done = false;   // the one project shown, and whether what is done with alone
  const more = el("button", "btn show-more");
  let reveal = null;   // the place of the first row "Show more" adds
  more.onclick = () => { reveal = visible.size; limits.set(listed, limits.get(listed) + PAGE); redraw(); };

  function refreshTimes() {
    for (const {node, item} of visible.values()) {
      if (!item.row) continue;
      const time = node.querySelector(".row-time"), label = timeOf(item.row);
      if (time.textContent !== label) time.textContent = label;
    }
  }

  function render(index, options) {
    const {query, settledView, current, whole} = options;
    if (query !== searched) {
      limits.delete("search");
      root.scrollTop = 0;
    }
    searched = query;
    listed = query ? "search" : settledView;
    if (!limits.has(listed)) limits.set(listed, query ? SEARCH_PAGE : PAGE);
    const view = buildListView(index, {query, settledView, only, done, isPinned, isOpen, isUnread, whole, limit: limits.get(listed)});
    if (!query && !settledView) only = view.project;
    const next = new Map();
    for (const entry of view.items) {
      const {id, row} = entry;
      const item = row ? {...entry, current: id === current, pinned: isPinned("session", id), model: row.model ? modelLabel(row.provider, row.model) : ""} : entry;
      const old = visible.get(id);
      next.set(id, reusable(old, item) ? old : {item, node: row ? rowNode(item, actions) : headingNode(item, settleFinished)});
    }
    if (next.size) placeRows(root, visible, next);
    else root.replaceChildren(el("p", "empty", emptyMessage({...options, done}, view)));
    visible = next;
    if (view.more) {
      more.textContent = `Show more · ${view.more} not shown`;
      if (root.lastChild !== more) root.append(more);
    } else more.remove();
    if (reveal != null) focusRow(rowNear([...next.values()], reveal));
    reveal = null;
    drawControls(view, options);
    drawFilters(view, done, narrowed => { ({only, done} = narrowed); root.scrollTop = 0; redraw(); });
    return {finished: view.finished, listed: view.items.filter(({row}) => row).map(({row}) => row)};
  }
  return {render, refreshTimes};
}
