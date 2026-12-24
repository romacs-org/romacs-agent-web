// The inbox as pure data: each session's state, the sections it sorts into,
// search, project labels, and what "Settle finished" takes.

export const STATES = {
  approval: ["Needs approval", "you"], question: ["Asks you", "you"], failed: ["Failed", "failed"],
  working: ["Working", "working"], waiting: ["Waiting on its workers", "working"], queued: ["Waiting on its queued messages", "working"],
  limited: ["At its usage limit", "limited"], watching: ["Waiting on job", "working"],
  completed: ["Completed", "done"], idle: ["Idle", "idle"], detached: ["Detached", "idle"],
  unstarted: ["Never started", "failed"], ended: ["Ended", "idle"], history: ["History", "idle"], settled: ["Settled", "idle"],
};

const LIVE = new Set(["you", "working", "limited"]);

export const stateOf = row => STATES[row.key] || [row.state || "Idle", "idle"];
export const kindOf = row => stateOf(row)[1];
export const isSettled = row => row.key === "settled";
export const isRoot = row => !row.parent;
export const isLive = row => LIVE.has(kindOf(row));
export const projectOf = row => (row.cwd || "~").replace(/\/+$/, "").replace(/^\/home\/[^/]+/, "~") || "/";
const asks = row => kindOf(row) === "you";
export const isFinished = (row, isPinned) => !isLive(row) && kindOf(row) !== "failed" && !isSettled(row) && !isPinned("session", row.id);

export function projectLabels(rows) {
  // Thousands of rows share far fewer directories.
  const paths = new Set([...new Set(rows.map(row => row.cwd))].map(cwd => projectOf({cwd})));
  const bases = new Map();
  for (const path of paths) {
    const base = path.split("/").filter(Boolean).pop() || path;
    bases.set(base, (bases.get(base) || 0) + 1);
  }
  const labels = new Map();
  for (const path of paths) {
    const parts = path.split("/").filter(Boolean);
    const base = parts[parts.length - 1] || path;
    const label = bases.get(base) > 1 && parts.length > 1 ? `${parts[parts.length - 2]}/${base}` : base;
    labels.set(path, label);
  }
  return labels;
}

// Where a session sorts, as mail does: what needs you, what is pinned, what
// is under way, then the rest by when it last did something.
const NEEDS = 0, PINNED = 1, WORKING = 2, REST = 3;

function rankOf(row, {asking, live}, isPinned) {
  const kind = kindOf(row);
  if (asking.get(row.id) || kind === "you" || kind === "failed") return NEEDS;
  if (isPinned("session", row.id)) return PINNED;
  return isLive(row) || live.get(row.id) ? WORKING : REST;
}

// One at work writes all the time: placed by when its turn began, it stays.
const placeTime = (row, rank) => (rank === WORKING && row.turn_start) || row.last_time || 0;

// Each row's rank is read once, however many times the sort compares it.
function sorted(rows, rank) {
  return rows.map(row => ({row, rank: rank(row)}))
    .sort((a, b) => a.rank - b.rank || placeTime(b.row, b.rank) - placeTime(a.row, a.rank));
}

// When the days before NOW began, by the calendar: not all are as long.
function daysOf(now) {
  const start = back => new Date(now.getFullYear(), now.getMonth(), now.getDate() - back).getTime() / 1000;
  return [["Today", start(0)], ["Yesterday", start(1)], ["This week", start(6)]];
}

function sectionOf({row, rank}, days) {
  if (rank !== REST) return ["Needs you", "Pinned", "Working"][rank];
  return days.find(([, start]) => (row.last_time || 0) >= start)?.[0] ?? "Earlier";
}

function indexChildren(all, rowsMap) {
  const children = new Map();
  for (const row of all) {
    if (!row.parent || !rowsMap.has(row.parent)) continue;
    if (!children.has(row.parent)) children.set(row.parent, []);
    children.get(row.parent).push(row);
  }
  return children;
}

// What runs or waits below each row: how many threads are live, and how
// many wait on you.
function indexSubtrees(all, children) {
  const live = new Map(), asking = new Map();
  const check = row => {
    if (live.has(row.id)) return;
    live.set(row.id, 0);
    let running = 0, count = 0;
    for (const kid of children.get(row.id) || []) {
      check(kid);
      running += isLive(kid) + live.get(kid.id);
      count += asks(kid) + (asking.get(kid.id) || 0);
    }
    live.set(row.id, running);
    asking.set(row.id, count);
  };
  for (const row of all) check(row);
  return {live, asking};
}

// What a search's words match, as the Romacs board's filter does: title,
// project, provider, model.
const searchText = row =>
  [row.title, projectOf(row), row.provider, row.model].filter(Boolean).join(" ").toLowerCase();

// Everything the list derives from the rows alone. It reads every session, so
// keep it until a row changes; a view of it reads only the roots.
export function indexRows(rowsMap) {
  const all = [...rowsMap.values()];
  const roots = all.filter(isRoot);
  const children = indexChildren(all, rowsMap);
  return {
    roots, children, ...indexSubtrees(all, children),
    labels: projectLabels(all),
    texts: new Map(roots.map(row => [row.id, searchText(row)])),
    settledCount: roots.filter(isSettled).length,
  };
}

function selectRoots({roots, live, texts}, {query, settledView}) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (query) return roots.filter(row => row.id === query || words.every(word => texts.get(row.id).includes(word)));
  return settledView ? roots.filter(isSettled) : roots.filter(row => !isSettled(row) || live.get(row.id));
}

// ROW and, unfolded, the threads under it.  A settled one shows for what is
// live below it, as context.
function flatten(root, {index, folded, inbox, isOpen, rank}, out) {
  const {children, live, asking, labels} = index;
  const seen = new Set();
  const visit = (row, depth, context) => {
    if (seen.has(row.id)) return;
    seen.add(row.id);
    const all = folded ? [] : children.get(row.id) || [];
    const kids = context ? all.filter(kid => isLive(kid) || live.get(kid.id)) : all;
    const unfolded = kids.length > 0 && (context || isOpen(row));
    const project = projectOf(row);
    out.push({
      id: row.id, row, project, projectLabel: labels.get(project) || project, depth, kidCount: kids.length,
      asking: asking.get(row.id) || 0, workers: live.get(row.id) || 0, unfolded, context,
    });
    if (unfolded) for (const kid of sorted(kids, rank)) visit(kid.row, depth + 1, context && !isLive(kid.row));
  };
  visit(root, 0, inbox && isSettled(root));
}

// Rows drawn at first, and by each "Show more".
export const PAGE = 100;

// The entries to draw, in order.  Only the inbox itself has headings, items
// with a `heading' and how many sessions it holds.
export function buildListView(index, {
  query = "", settledView = false, isPinned = () => false, isOpen = () => false, isUnread = () => false,
  limit = PAGE, now = new Date(),
} = {}) {
  const folded = Boolean(query), inbox = !folded && !settledView;
  const rank = row => rankOf(row, index, isPinned);
  const matched = sorted(selectRoots(index, {query, settledView}), rank);
  const days = daysOf(now);
  const section = inbox ? entry => sectionOf(entry, days) : () => null;
  const held = new Map();
  if (inbox) for (const entry of matched) held.set(section(entry), (held.get(section(entry)) || 0) + 1);

  const items = [], selected = matched.slice(0, limit);
  let heading = null;
  for (const entry of selected) {
    const name = section(entry);
    if (name !== heading) items.push({id: `# ${name}`, heading: name, count: held.get(name)});
    heading = name;
    flatten(entry.row, {index, folded, inbox, isOpen, rank}, items);
  }
  return {
    items,
    unread: matched.filter(({row}) => isUnread(row)).length,
    activeCount: matched.length,
    more: matched.length - selected.length,
    finished: inbox ? selected.map(({row}) => row)
      .filter(row => !index.live.get(row.id) && !isUnread(row) && isFinished(row, isPinned)) : [],
    settledCount: index.settledCount,
  };
}
