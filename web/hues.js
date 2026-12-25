// A colour for each project, so that the eye finds its sessions.  This
// device keeps which is whose: a new project never repaints the others.

const KEY = "romacs-hues", HUES = 6;

function load() {
  try { return new Map(Object.entries(JSON.parse(localStorage.getItem(KEY)) || {})); }
  catch { return new Map(); }
}

const hues = load();

// The colour of PROJECT: its own, else the one fewest others have.
export function hueOf(project) {
  if (!hues.has(project)) {
    const used = Array(HUES).fill(0);
    for (const hue of hues.values()) used[hue]++;
    hues.set(project, used.indexOf(Math.min(...used)));
    try { localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(hues))); }
    catch { /* They last as long as the page. */ }
  }
  return hues.get(project);
}
