// The inbox as pure data: each session's state, the sections it sorts into,
// search, project labels, and what "Settle finished" takes.

const STATES = {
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
const isRoot = row => !row.parent;
export const isLive = row => LIVE.has(kindOf(row));
export const projectOf = row => (row.cwd || "~").replace(/\/+$/, "").replace(/^\/home\/[^/]+/, "~") || "/";
const asks = row => kindOf(row) === "you";
const isFinished = (row, isPinned) => !isLive(row) && kindOf(row) !== "failed" && !isSettled(row) && !isPinned("session", row.id);

// A worktree's directory is its project's: one kept inside it
// (~/web/app/.claude/worktrees/x), or beside others (~/Worktrees/app/x).
const homeOf = path => path.replace(/\/\.[^/]+\/worktrees\/.*$/, "");
const worktreeOf = path => path.match(/(?:^|\/)worktrees\/([^/]+)/i)?.[1];

// The name of each project: its directory's, with the one above it where two share it.
export function projectLabels(rows) {
  // Thousands of rows share far fewer directories.
  const paths = new Set([...new Set(rows.map(row => row.cwd))].map(cwd => projectOf({cwd})));
  const homes = new Set([...paths].map(homeOf).filter(path => !worktreeOf(path)));
  const bases = new Map();
  for (const home of homes) {
    const base = home.split("/").filter(Boolean).pop() || home;
    bases.set(base, (bases.get(base) || 0) + 1);
  }
  const labels = new Map();
  for (const path of paths) {
    const home = homeOf(path), parts = home.split("/").filter(Boolean);
    const base = parts[parts.length - 1] || home;
    labels.set(path, worktreeOf(home) ?? (bases.get(base) > 1 && parts.length > 1 ? `${parts[parts.length - 2]}/${base}` : base));
  }
  return labels;
}

// Where a session sorts, as on the Romacs board: what needs you (a request,
// then a failure, then an end you have not read), what is pinned, what is
// under way, and what is done with.
const ASKS = 0, FAILED = 1, ENDED = 2, PINNED = 3, WORKING = 4, DONE = 5;
const SECTIONS = ["Needs you", "Needs you", "Needs you", "Pinned", "Working", "Done"];

function needOf(row, isUnread, asking = 0) {
  const kind = kindOf(row);
  return asking || kind === "you" ? ASKS : kind === "failed" ? FAILED : isUnread(row) ? ENDED : null;
}

function rankOf(row, {asking, live}, {isPinned, isUnread}) {
  const need = needOf(row, isUnread, asking.get(row.id));
  if (need != null) return need;
  if (isPinned("session", row.id)) return PINNED;
  return isLive(row) || live.get(row.id) ? WORKING : DONE;
}

// One at work writes all the time: placed by when its turn began, it stays.
const placeTime = (row, rank) => (rank === WORKING && row.turn_start) || row.last_time || 0;

// Each row's rank is read once, however many times the sort compares it.
function sorted(rows, rank) {
  return rows.map(row => ({row, rank: rank(row)}))
    .sort((a, b) => a.rank - b.rank || placeTime(b.row, b.rank) - placeTime(a.row, a.rank));
}

// The sessions that need you, the most urgent first: a thread that asks is
// one itself.  Read from the rows alone, so a chat can ask at any change.
export function needsYou(rows, isUnread) {
  const found = [];
  for (const row of rows) {
    if (isSettled(row)) continue;
    const need = needOf(row, isUnread);
    if (need != null && (isRoot(row) || need === ASKS)) found.push(row);
  }
  return sorted(found, row => needOf(row, isUnread)).map(({row}) => row);
}

// What goes on below each session: its threads at work or above one at work,
// how many there are in all, and how many of them ask.  Thousands of sessions
// are over and a few are live, so it is counted from those up.
function indexThreads(rowsMap) {
  const threads = new Map(), live = new Map(), asking = new Map(), placed = new Set();
  const add = (counts, id) => counts.set(id, (counts.get(id) || 0) + 1);
  for (const row of rowsMap.values()) {
    if (!isLive(row)) continue;
    const met = new Set([row.id]);   // each once, even if parents ran in a circle
    for (let kid = row, parent; (parent = rowsMap.get(kid.parent)) && !met.has(parent.id); kid = parent) {
      met.add(parent.id);
      add(live, parent.id);
      if (asks(row)) add(asking, parent.id);
      if (placed.has(kid.id)) continue;
      placed.add(kid.id);
      if (threads.has(parent.id)) threads.get(parent.id).push(kid); else threads.set(parent.id, [kid]);
    }
  }
  return {threads, live, asking};
}

// What a search's words match, as the Romacs board's filter does: title,
// project, provider, model.
const searchText = row =>
  [row.title, projectOf(row), row.provider, row.model].filter(Boolean).join(" ").toLowerCase();

// Everything the list derives from the rows alone. It reads every session, so
// keep it until a row changes; a view of it reads only the roots. LABELS are
// theirs, which only change with a directory.
export function indexRows(rowsMap, labels = projectLabels([...rowsMap.values()])) {
  const roots = [...rowsMap.values()].filter(isRoot);
  return {
    roots, labels, ...indexThreads(rowsMap),
    texts: new Map(roots.map(row => [row.id, searchText(row)])),
    settledCount: roots.filter(isSettled).length,
  };
}

function selectRoots({roots, live, texts}, {query, settledView}) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (query) return roots.filter(row => row.id === query || words.every(word => texts.get(row.id).includes(word)));
  return settledView ? roots.filter(isSettled) : roots.filter(row => !isSettled(row) || live.get(row.id));
}

// ROW and, unfolded, the threads at work under it: those over are its own
// chat's to list.  Folded, one that asks still shows, a tap from its answer.
// A settled one shows for what is live below it, as context.
function flatten(root, {index, folded, inbox, isOpen, isUnread, rank}, out) {
  const {threads, asking, labels} = index;
  const seen = new Set();
  const visit = (row, depth, context) => {
    if (seen.has(row.id)) return;
    seen.add(row.id);
    const kids = folded ? [] : threads.get(row.id) || [];
    const unfolded = kids.length > 0 && (context || isOpen(row));
    const shown = unfolded ? kids : kids.filter(kid => asks(kid) || asking.get(kid.id));
    const project = projectOf(row);
    out.push({
      id: row.id, row, project, projectLabel: labels.get(project) || project, depth, kidCount: kids.length,
      asking: asking.get(row.id) || 0, unread: isUnread(row), unfolded, context,
    });
    for (const kid of sorted(shown, rank)) visit(kid.row, depth + 1, context && !isLive(kid.row));
  };
  visit(root, 0, inbox && isSettled(root));
}

// The projects of ENTRIES and how many of each need you, those first.
function projectsOf(entries, label) {
  const needs = new Map();
  for (const {row, rank} of entries) {
    const name = label(row);
    needs.set(name, (needs.get(name) || 0) + (rank <= ENDED));
  }
  return [...needs].map(([name, count]) => ({name, needs: count}))
    .sort((a, b) => (b.needs > 0) - (a.needs > 0) || a.name.localeCompare(b.name));
}

// Rows drawn at first, and by each "Show more".
export const PAGE = 100;

// The entries to draw, in order.  Only the inbox itself has headings, items
// with a `heading' and how many sessions it holds; ONLY narrows it to a project
// and DONE to what is done with.
// Until the index is WHOLE nothing says that you are not needed.
export function buildListView(index, {
  query = "", settledView = false, only = null, done = false, isPinned = () => false, isOpen = () => false, isUnread = () => false,
  limit = PAGE, whole = true,
} = {}) {
  const folded = Boolean(query), inbox = !folded && !settledView;
  const rank = row => rankOf(row, index, {isPinned, isUnread});
  const label = row => index.labels.get(projectOf(row));
  const found = sorted(selectRoots(index, {query, settledView}), rank);
  const projects = inbox ? projectsOf(found, label) : [];
  const project = projects.some(({name}) => name === only) ? only : null;
  const matched = found.filter(entry => (!project || label(entry.row) === project) && (!inbox || !done || entry.rank === DONE));
  const held = new Map();
  for (const entry of matched) held.set(SECTIONS[entry.rank], (held.get(SECTIONS[entry.rank]) || 0) + 1);

  const items = [], selected = matched.slice(0, limit);
  const finished = inbox ? selected.map(({row}) => row)
    .filter(row => !index.live.get(row.id) && !isUnread(row) && isFinished(row, isPinned)) : [];
  let heading = null;
  if (inbox && !done && matched.length && !held.has("Needs you")) items.push({id: "# none", heading: whole ? "Nothing needs you" : "Catching up…", count: 0});
  for (const entry of selected) {
    const name = SECTIONS[entry.rank];
    if (inbox && name !== heading) {
      items.push({id: `# ${name}`, heading: name, count: held.get(name), finished: entry.rank === DONE ? finished.length : 0});
    }
    heading = name;
    flatten(entry.row, {index, folded, inbox, isOpen, isUnread, rank}, items);
  }
  return {
    items, projects, project,
    needs: projects.reduce((sum, {needs}) => sum + needs, 0),
    activeCount: matched.length,
    more: matched.length - selected.length,
    finished,
    settledCount: index.settledCount,
  };
}
