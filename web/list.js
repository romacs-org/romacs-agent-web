// Pure session list projection: state classification, root-owned visibility,
// search filtering, project grouping, and "settle finished" selection.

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
export const isFinished = (row, isPinned) => !(kindOf(row) in URGENT) && !isSettled(row) && !isPinned("session", row.id);

const compareRows = isPinned => (a, b) =>
  isPinned("session", b.id) - isPinned("session", a.id)
  || (URGENT[kindOf(a)] ?? 9) - (URGENT[kindOf(b)] ?? 9)
  || (b.last_time || 0) - (a.last_time || 0);

function indexChildren(all, rowsMap) {
  const children = new Map();
  for (const row of all) {
    if (!row.parent || !rowsMap.has(row.parent)) continue;
    if (!children.has(row.parent)) children.set(row.parent, []);
    children.get(row.parent).push(row);
  }
  return children;
}

function indexLiveSubtrees(all, children) {
  const live = new Map();
  const check = row => {
    if (live.has(row.id)) return live.get(row.id);
    live.set(row.id, false);
    let has = false;
    for (const kid of children.get(row.id) || []) {
      if (isLive(kid) || check(kid)) has = true;
    }
    live.set(row.id, has);
    return has;
  };
  for (const row of all) check(row);
  return live;
}

function selectRoots(roots, liveUnder, {query, settledView, order}) {
  const folded = query.toLowerCase();
  const entries = folded
    ? roots
        .filter(row => `${row.title || ""} ${projectOf(row)}`.toLowerCase().includes(folded) || row.id === query)
        .map(row => ({row, context: false}))
    : settledView
      ? roots.filter(isSettled).map(row => ({row, context: false}))
      : roots
          .filter(row => !isSettled(row) || liveUnder.get(row.id))
          .map(row => ({row, context: isSettled(row)}));
  return entries.sort((a, b) => order(a.row, b.row));
}

function groupProjects(entries, isPinned) {
  const projects = new Map();
  for (const entry of entries) {
    const project = projectOf(entry.row);
    if (!projects.has(project)) projects.set(project, []);
    projects.get(project).push(entry);
  }
  return [...projects].sort(([a], [b]) => isPinned("project", b) - isPinned("project", a));
}

function kidsOf(row, context, children, liveUnder, order) {
  const kids = children.get(row.id) || [];
  const visible = context ? kids.filter(kid => isLive(kid) || liveUnder.get(kid.id)) : kids;
  return [...visible].sort(order);
}

function flattenEntry(entry, {folded, children, liveUnder, order, isOpen}, out) {
  const seen = new Set();
  const visit = (row, depth, context) => {
    if (seen.has(row.id)) return;
    seen.add(row.id);
    const kids = folded ? [] : kidsOf(row, context, children, liveUnder, order);
    const unfolded = kids.length > 0 && (context || isOpen(row, kids));
    out.push({row, depth, kidCount: kids.length, unfolded, context});
    if (unfolded) for (const kid of kids) visit(kid, depth + 1, context && !isLive(kid));
  };
  visit(entry.row, 0, entry.context);
}

export function buildListView(rowsMap, {query = "", settledView = false, isPinned = () => false, isOpen = () => false, limit = 300} = {}) {
  const all = [...rowsMap.values()];
  const roots = all.filter(isRoot);
  const children = indexChildren(all, rowsMap);
  const liveUnder = indexLiveSubtrees(all, children);
  const order = compareRows(isPinned);
  const folded = Boolean(query);
  const selected = selectRoots(roots, liveUnder, {query, settledView, order}).slice(0, limit);
  const ranked = groupProjects(selected, isPinned);
  const finished = settledView || folded
    ? []
    : selected.filter(({row, context}) => !context && isFinished(row, isPinned)).map(({row}) => row);

  const projects = ranked.map(([project, entries]) => {
    const items = [];
    for (const entry of entries) flattenEntry(entry, {folded, children, liveUnder, order, isOpen}, items);
    return {project, threads: entries.map(({row}) => row), items};
  });

  return {
    projects,
    finished,
    settledCount: roots.filter(isSettled).length,
  };
}
