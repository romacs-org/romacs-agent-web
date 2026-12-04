// Pure session list projection: state classification, tree visibility,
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

function markVisibility(all, children, settledView) {
  const marks = new Map();
  const mark = row => {
    if (marks.has(row.id)) return marks.get(row.id);
    marks.set(row.id, null);
    let under = false;
    for (const kid of children.get(row.id) || []) if (mark(kid)) under = true;
    const value = isSettled(row) === settledView ? "own" : under ? "context" : null;
    marks.set(row.id, value);
    return value;
  };
  for (const row of all) mark(row);
  return marks;
}

function makeKidsOf(children, marks) {
  const hidden = row => marks.get(row.id) === "context" && row.settled_seq === -1;
  const kidsOf = (row, seen = new Set()) => {
    if (seen.has(row.id)) return [];
    seen.add(row.id);
    return (children.get(row.id) || [])
      .filter(kid => marks.get(kid.id))
      .flatMap(kid => hidden(kid) ? kidsOf(kid, seen) : [kid]);
  };
  return {hidden, kidsOf};
}

function selectRoots(all, rowsMap, marks, hidden, kidsOf, query, order) {
  const folded = query.toLowerCase();
  const entries = folded
    ? all
        .filter(row => `${row.title || ""} ${projectOf(row)}`.toLowerCase().includes(folded) || row.id === query)
        .map(row => [row, projectOf(row)])
    : all
        .filter(row => (!row.parent || !rowsMap.has(row.parent)) && marks.get(row.id))
        .flatMap(row => hidden(row) ? kidsOf(row).map(kid => [kid, projectOf(row)]) : [[row, projectOf(row)]]);
  return entries.sort(([a], [b]) => order(a, b));
}

function groupProjects(entries, isPinned, limit) {
  const projects = new Map();
  for (const [row, project] of entries.slice(0, limit)) {
    if (!projects.has(project)) projects.set(project, []);
    projects.get(project).push(row);
  }
  return [...projects].sort(([a], [b]) => isPinned("project", b) - isPinned("project", a));
}

function collectFinished(threads, kidsOf, marks, isPinned, out) {
  for (const row of threads) {
    if (marks.get(row.id) === "own" && isFinished(row, isPinned)) out.push(row);
    collectFinished(kidsOf(row), kidsOf, marks, isPinned, out);
  }
}

export function buildListView(rowsMap, {query = "", settledView = false, isPinned = () => false, isOpen = () => false, limit = 300} = {}) {
  const all = [...rowsMap.values()];
  const children = indexChildren(all, rowsMap);
  const marks = markVisibility(all, children, settledView);
  const {hidden, kidsOf} = makeKidsOf(children, marks);
  const order = compareRows(isPinned);
  const folded = Boolean(query);
  const ranked = groupProjects(selectRoots(all, rowsMap, marks, hidden, kidsOf, query, order), isPinned, limit);
  const finished = [];

  const flatten = (row, depth, out) => {
    const kids = folded ? [] : kidsOf(row).sort(order);
    const context = !folded && marks.get(row.id) === "context";
    if (!context && isFinished(row, isPinned)) finished.push(row);
    const unfolded = kids.length > 0 && (context || isOpen(row, kids));
    out.push({row, depth, kidCount: kids.length, unfolded, context});
    if (unfolded) for (const kid of kids) flatten(kid, depth + 1, out);
    else if (!settledView) collectFinished(kids, kidsOf, marks, isPinned, finished);
  };

  const projects = ranked.map(([project, threads]) => {
    const items = [];
    for (const row of threads) flatten(row, 0, items);
    return {project, threads, items};
  });

  return {
    projects,
    finished: settledView || folded ? [] : finished,
    settledCount: all.filter(isSettled).length,
  };
}
