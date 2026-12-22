// Pure session todo-list projection: state classification, root-owned visibility,
// search filtering, project short labels, and "settle finished" selection.

export const STATES = {
  approval: ["Needs approval", "you"], question: ["Asks you", "you"], failed: ["Failed", "failed"],
  working: ["Working", "working"], waiting: ["Waiting on its workers", "working"], watching: ["Waiting on job", "working"],
  completed: ["Completed", "done"], idle: ["Idle", "idle"], detached: ["Detached", "idle"],
  unstarted: ["Never started", "failed"], ended: ["Ended", "idle"], history: ["History", "idle"], settled: ["Settled", "idle"],
};

export const URGENT = {you: 0, failed: 1, working: 2};

export const stateOf = row => STATES[row.key] || [row.state || "Idle", "idle"];
export const kindOf = row => stateOf(row)[1];
export const isSettled = row => row.key === "settled";
export const isRoot = row => !row.parent;
export const isLive = row => {
  const kind = kindOf(row);
  return kind === "you" || kind === "working";
};
export const projectOf = row => (row.cwd || "~").replace(/\/+$/, "").replace(/^\/home\/[^/]+/, "~") || "/";
const asks = row => kindOf(row) === "you";
export const isFinished = (row, isPinned) => !(kindOf(row) in URGENT) && !isSettled(row) && !isPinned("session", row.id);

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

// A session whose thread waits on you ranks with those that do.
const compareRows = (isPinned, asking) => {
  const rank = row => asking.get(row.id) ? URGENT.you : URGENT[kindOf(row)] ?? 9;
  return (a, b) =>
    isPinned("session", b.id) - isPinned("session", a.id)
    || rank(a) - rank(b)
    || (b.last_time || 0) - (a.last_time || 0);
};

function indexChildren(all, rowsMap) {
  const children = new Map();
  for (const row of all) {
    if (!row.parent || !rowsMap.has(row.parent)) continue;
    if (!children.has(row.parent)) children.set(row.parent, []);
    children.get(row.parent).push(row);
  }
  return children;
}

// What runs or waits below each row: whether any thread is live, and how
// many wait on you.
function indexSubtrees(all, children) {
  const live = new Map(), asking = new Map();
  const check = row => {
    if (live.has(row.id)) return;
    live.set(row.id, false);
    let has = false, count = 0;
    for (const kid of children.get(row.id) || []) {
      check(kid);
      if (isLive(kid) || live.get(kid.id)) has = true;
      count += asks(kid) + (asking.get(kid.id) || 0);
    }
    live.set(row.id, has);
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

function selectRoots({roots, live, texts}, {query, settledView, order}) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const matches = row => row.id === query || words.every(word => texts.get(row.id).includes(word));
  const entries = query
    ? roots.filter(matches).map(row => ({row, context: false}))
    : settledView
      ? roots.filter(isSettled).map(row => ({row, context: false}))
      : roots
          .filter(row => !isSettled(row) || live.get(row.id))
          .map(row => ({row, context: isSettled(row)}));
  return entries.sort((a, b) => order(a.row, b.row));
}

function kidsOf(row, context, children, liveUnder, order) {
  const kids = children.get(row.id) || [];
  const visible = context ? kids.filter(kid => isLive(kid) || liveUnder.get(kid.id)) : kids;
  return [...visible].sort(order);
}

function flattenEntry(entry, {folded, children, liveUnder, asking, labels, order, isOpen}, out) {
  const seen = new Set();
  const visit = (row, depth, context) => {
    if (seen.has(row.id)) return;
    seen.add(row.id);
    const kids = folded ? [] : kidsOf(row, context, children, liveUnder, order);
    const unfolded = kids.length > 0 && (context || isOpen(row, kids));
    const project = projectOf(row);
    out.push({row, project, projectLabel: labels.get(project) || project, depth, kidCount: kids.length, asking: asking.get(row.id) || 0, unfolded, context});
    if (unfolded) for (const kid of kids) visit(kid, depth + 1, context && !isLive(kid));
  };
  visit(entry.row, 0, entry.context);
}

function countUrgent(entries, asking) {
  const counts = {you: 0, failed: 0, working: 0};
  for (const {row, context} of entries) {
    counts.you += asking.get(row.id) || 0;
    if (context) continue;
    const kind = kindOf(row);
    if (kind in counts) counts[kind]++;
  }
  return counts;
}

// Rows drawn at first, and by each "Show more".
export const PAGE = 100;

export function buildListView(index, {query = "", settledView = false, isPinned = () => false, isOpen = () => false, limit = PAGE} = {}) {
  const {children, live: liveUnder, asking, labels, settledCount} = index;
  const order = compareRows(isPinned, asking);
  const folded = Boolean(query);
  const matched = selectRoots(index, {query, settledView, order});
  const selected = matched.slice(0, limit);
  const items = [];
  for (const entry of selected) flattenEntry(entry, {folded, children, liveUnder, asking, labels, order, isOpen}, items);
  const finished = settledView || folded
    ? []
    : selected.filter(({row, context}) => !context && !asking.get(row.id) && isFinished(row, isPinned)).map(({row}) => row);

  return {
    items,
    counts: countUrgent(matched, asking),
    activeCount: matched.length,
    more: matched.length - selected.length,
    finished,
    settledCount,
  };
}
