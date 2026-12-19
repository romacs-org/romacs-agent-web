// Pinned sessions and projects.  Romacs has no pins, so they are this
// device's own, kept in its storage.

const KEY = "romacs-pins";

function load() {
  try { return new Set(JSON.parse(localStorage.getItem(KEY)) || []); }
  catch { return new Set(); }
}

const pins = load();
const key = (kind, id) => `${kind}:${id}`;

export const pinned = (kind, id) => pins.has(key(kind, id));

export function togglePin(kind, id) {
  const k = key(kind, id);
  if (pins.has(k)) pins.delete(k); else pins.add(k);
  try { localStorage.setItem(KEY, JSON.stringify([...pins])); }
  catch { /* Pins remain in memory. */ }
}
