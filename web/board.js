import {$, el} from "./dom.js";
import {PAGE, URGENT, stateOf, kindOf, isSettled, buildListView} from "./list.js";
import {swipeable} from "./swipe.js";

const date = new Intl.DateTimeFormat([], {month: "short", day: "numeric"});
export function ago(t) {
  if (!t) return "";
  const s = Math.max(0, Date.now() / 1000 - t);
  if (s < 60) return "now";
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  if (s < 7 * 86400) return `${Math.floor(s / 86400)}d`;
  const stamp = new Date(t * 1000);
  return Number.isNaN(stamp.getTime()) ? "" : date.format(stamp);
}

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
  const toggle = el("button", "count", `${unfolded ? "▾" : "▸"} ⑂ ${kids}`);
  toggle.setAttribute("aria-expanded", String(unfolded));
  toggle.setAttribute("aria-label", `${unfolded ? "Hide" : "Show"} ${kids} threads`);
  toggle.onclick = event => {
    event.stopPropagation();
    fold(row.id, !unfolded);
  };
  return toggle;
}

function rowNode({row, project, projectLabel, depth, kidCount, asking, unfolded, context, current, pinned, settledView},
                 {visit, settle, rowActions, fold}) {
  const node = el("div", depth ? "row child" : "row todo");
  node.dataset.id = row.id;
  node.style.setProperty("--depth", depth);
  if (current) node.setAttribute("aria-current", "true");
  if ((context || kindOf(row) === "idle") && !asking) node.classList.add("quiet");
  const [word] = stateOf(row);
  const own = row.activity ? `${word}: ${row.activity}` : word;
  // A folded thread's question would otherwise show nowhere on the board.
  const status = asking ? `${asking} thread${asking === 1 ? " needs" : "s need"} you · ${own}` : own;
  node.title = `${row.title || "Untitled session"} · ${project} · ${status}`;
  node.append(dot(row, asking ? "you" : kindOf(row)));
  if (depth === 0) {
    const body = el("button", "row-body");
    const top = el("span", "row-top");
    if (pinned) top.append(el("span", "pin", "📌"));
    top.append(el("span", "row-title", row.title || "Untitled session"));
    const sub = el("span", "row-sub");
    if (row.activity) sub.classList.add("has-activity");
    sub.append(el("span", "row-project", projectLabel));
    sub.append(el("span", "row-state", isSettled(row) && !settledView && !asking ? "Settled" : status));
    const when = ago(row.last_time);
    if (when) sub.append(el("span", "row-time", when));
    body.append(top, sub);
    node.append(body);
    if (kidCount) node.append(foldButton(row, kidCount, unfolded, fold));
    if (!context) node.append(settleButton(row, settle));
  } else {
    if (pinned) node.append(el("span", "pin", "📌"));
    node.append(el("button", "row-title", row.title || "Untitled session"));
    if (kidCount) node.append(foldButton(row, kidCount, unfolded, fold));
    node.append(el("span", "row-time", ago(row.last_time)));
  }
  node.onclick = () => visit(row.id);
  const showActions = () => rowActions(row, project + " · " + status);
  node.addEventListener("contextmenu", showActions);
  const on = !isSettled(row);
  return swipeable(node, {label: on ? "Settle" : "Bring back", act: () => settle(row.id, on), hold: showActions});
}

const TALLY = {you: "need you", failed: "failed", working: "working"};

function drawTallies(counts) {
  const nodes = [];
  for (const kind of Object.keys(URGENT)) {
    if (!counts[kind]) continue;
    const mark = el("span", "dot");
    mark.dataset.kind = kind;
    const tally = el("span", "tally", String(counts[kind]));
    tally.prepend(mark);
    tally.title = `${counts[kind]} ${TALLY[kind]}`;
    tally.append(el("span", "visually-hidden", " " + TALLY[kind]));
    nodes.push(tally);
  }
  $("list-tallies").replaceChildren(...nodes);
}

function drawControls({counts, activeCount, finished, settledCount}, {query, settledView, ready}) {
  $("list-label").textContent = query ? `${activeCount} match${activeCount === 1 ? "" : "es"}` : settledView ? "Settled" : "Sessions";
  drawTallies(settledView || query ? {} : counts);
  $("settled").textContent = settledView ? "‹ Active" : `Settled ${settledCount}`;
  $("settled").hidden = !settledView && !settledCount;
  $("settle-finished").textContent = `Settle ${finished.length}`;
  $("settle-finished").hidden = !finished.length || !ready;
}

function emptyMessage({query, settledView}, settledCount) {
  if (query) return "No matching sessions.";
  if (settledView) return "Nothing is settled.";
  return settledCount ? "All settled." : "No sessions.";
}

// The relay replaces changed rows. A row can also change appearance because
// of its siblings (labels, folds), selection, or device-local pins.
function reusable(previous, item) {
  return previous && !previous.node.classList.contains("gone")
    && Object.keys(item).every(key => previous.item[key] === item[key]);
}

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
    else focusRow(next.get(id) ?? [...next.values()][Math.min(place, next.size - 1)]);
  }
}

// A search draws its best matches first: rows cost more than the filtering,
// and each letter replaces them.
const SEARCH_PAGE = 30;

export function makeBoard(root, {visit, settle, rowActions, redraw, isPinned}) {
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
  let searched = "", listed;
  const more = el("button", "btn show-more");
  let reveal = null;   // the place of the first row "Show more" adds
  more.onclick = () => { reveal = visible.size; limits.set(listed, limits.get(listed) + PAGE); redraw(); };

  function refreshTimes() {
    for (const {node, item} of visible.values()) {
      const time = node.querySelector(".row-time");
      const label = ago(item.row.last_time);
      if (time && time.textContent !== label) time.textContent = label;
    }
  }

  function render(index, options) {
    const {query, settledView, current} = options;
    if (query !== searched) {
      limits.delete("search");
      root.scrollTop = 0;
    }
    searched = query;
    listed = query ? "search" : settledView;
    if (!limits.has(listed)) limits.set(listed, query ? SEARCH_PAGE : PAGE);
    const view = buildListView(index, {query, settledView, isPinned, isOpen, limit: limits.get(listed)});
    const next = new Map();
    for (const entry of view.items) {
      const id = entry.row.id;
      const item = {...entry, current: id === current, pinned: isPinned("session", id), settledView};
      const old = visible.get(id);
      next.set(id, reusable(old, item) ? old : {item, node: rowNode(item, actions)});
    }
    if (next.size) placeRows(root, visible, next);
    else root.replaceChildren(el("p", "empty", emptyMessage(options, view.settledCount)));
    visible = next;
    if (view.more) {
      more.textContent = `Show more · ${view.more} not shown`;
      if (root.lastChild !== more) root.append(more);
    } else more.remove();
    if (reveal != null) focusRow([...next.values()][reveal]);
    reveal = null;
    drawControls(view, options);
    return view.finished;
  }
  return {render, refreshTimes};
}
