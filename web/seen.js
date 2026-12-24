import {isLive} from "./list.js";

// What has been read.  Romacs keeps the last turn its own chat showed
// (`seen_seq'); a session read here is this device's to remember, as the
// protocol has no way to say so.

const KEY = "romacs-seen", MOST = 500;

function load() {
  try { return new Map(JSON.parse(localStorage.getItem(KEY)) || []); }
  catch { return new Map(); }
}

const seen = load();

function keep(id, seq) {
  seen.delete(id);
  seen.set(id, seq);
  while (seen.size > MOST) seen.delete(seen.keys().next().value);
  try { localStorage.setItem(KEY, JSON.stringify([...seen])); }
  catch { /* It stays in memory. */ }
}

const BY_HAND = -1;

// Whether ROW ended a turn that neither Romacs nor this device has shown.
function hasNews(row, here) {
  if (here === BY_HAND) return true;
  if (row.seen_seq == null && here == null) return false;
  return row.done_seq > Math.max(row.seen_seq ?? 0, here ?? 0);
}

// Whether ROW has news to read.  One under way ends turns as it goes (each
// report of a worker wakes it): it is news once it stops.
export function isUnread(row) {
  if (row.parent || row.key === "settled") return false;
  const here = seen.get(row.id);
  return here === BY_HAND || (!isLive(row) && hasNews(row, here));
}

export function markRead(row) {
  if (!row.parent && hasNews(row, seen.get(row.id))) keep(row.id, row.done_seq);
}

export function markUnread(row) {
  keep(row.id, BY_HAND);
}
