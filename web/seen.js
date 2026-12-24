import {isLive} from "./list.js";

// What has been read.  Romacs keeps the last turn its own chat showed
// (`seen_seq'); a session read here is this browser's to remember, as the
// protocol has no way to say so.  Each session has a key of its own, so that
// two tabs do not overwrite each other.

const PREFIX = "romacs-seen:", BY_HAND = -1;
const seen = new Map();

try {
  for (const key of Object.keys(localStorage)) {
    if (key.startsWith(PREFIX)) seen.set(key.slice(PREFIX.length), Number(localStorage.getItem(key)));
  }
} catch { /* Nothing is stored; marks last as long as the page. */ }

function keep(id, seq) {
  seen.set(id, seq);
  try { localStorage.setItem(PREFIX + id, seq); } catch { /* It stays in memory. */ }
}

function forget(id) {
  seen.delete(id);
  try { localStorage.removeItem(PREFIX + id); } catch { /* Likewise. */ }
}

// Whether ROW ended a turn that neither Romacs nor this browser has shown.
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

// Mark ROW read as far as the record UPTO; whether that changed anything.
export function markRead(row, upto = row.done_seq) {
  const here = seen.get(row.id), read = Math.min(row.done_seq, upto);
  if (row.parent || !hasNews(row, here) || read <= (here ?? 0) && here !== BY_HAND) return false;
  keep(row.id, read);
  return true;
}

export function markUnread(row) {
  keep(row.id, BY_HAND);
}

// Drop the marks that ROWS, every session by its id, no longer needs.
export function pruneSeen(rows) {
  for (const [id, seq] of seen) {
    const row = rows.get(id);
    if (!row || (seq !== BY_HAND && row.seen_seq >= seq)) forget(id);
  }
}

// Call CHANGED when another tab reads or marks a session.
export function watchSeen(changed) {
  addEventListener("storage", ({key, newValue}) => {
    if (!key?.startsWith(PREFIX)) return;
    const id = key.slice(PREFIX.length);
    if (newValue == null) seen.delete(id); else seen.set(id, Number(newValue));
    changed();
  });
}
