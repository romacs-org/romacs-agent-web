// The list of sessions, as Romacs has it.  The copy saved here shows at once;
// what changed since, or a first page and the rest, replaces it; then each
// notification takes it one revision further.

import {cached, save} from "./cache.js";
import {indexRows, isSettled, projectLabels} from "./list.js";

const usable = reply => Array.isArray(reply?.rows) && reply.rows.every(row => typeof row?.id === "string");

// ON hears `whole' once every session is here, `changed' with the rows that
// came, `draw' and, for a change that can wait its turn, `drawSoon'.
export function makeFeed(client, on, storage = {cached, save}) {
  const rows = new Map();          // id -> row; only `put' changes it
  let index = null;                // what the inbox derives from the rows, until one changes
  let labels = null;               // their projects' names, until a directory does
  let status = "loading", error = null;
  let revision = null, generation = null;
  let run = 0;                     // the subscription that counts: a later one replaces it
  let held = null;                 // changes that came while one was read

  function put(changed = [], removed = []) {
    index = null;
    for (const row of changed) {
      if (rows.get(row.id)?.cwd !== row.cwd) labels = null;
      rows.set(row.id, row);
    }
    for (const id of removed) if (rows.delete(typeof id === "string" ? id : id.id)) labels = null;
  }

  // ALL are every session there is: others here are gone.
  function replace(all) {
    const here = new Set(all.map(row => row.id));
    put(all, [...rows.keys()].filter(id => !here.has(id)));
  }

  const names = () => labels ??= projectLabels([...rows.values()]);

  // The sessions as they were, to look at before Romacs answers: those in the
  // inbox, soon read, then with the thousands settled a base to go on from.
  async function restore() {
    const [inbox, board] = ["inbox", "board"].map(storage.cached);
    const first = await inbox;
    if (usable(first)) show(first);
    const saved = await board;
    if (!usable(saved)) return;
    replace(saved.rows);
    ({generation, revision} = saved);
    show(saved);
  }

  function show(some) {
    put(some.rows, some.removed);
    on.changed(some.rows);
    on.draw();
  }

  const restored = restore();

  // A service said hello, serving GENERATION: whether it is another than
  // these rows came from, so that they are no base to go on from.  They show
  // until its own come.
  async function welcome(serving) {
    await restored;
    if (serving === generation) return false;
    status = "loading"; revision = null; generation = serving;
    return true;
  }

  async function watch() {
    const mine = ++run;
    held = [];
    status = "loading"; error = null;
    on.draw();
    const base = revision != null ? {since: revision, generation} : {};
    try {
      const reply = await client.paged("agents/sessions.watch", base, ["rows", "removed"],
        first => { if (mine === run) show(first); });   // those in use come first
      if (mine !== run) return;
      const reset = reply.reset || revision == null;
      if (reset) replace(reply.rows); else put(reply.rows, reply.removed);
      revision = reply.revision;
      const pending = held;
      held = null;
      status = "ready"; error = null;
      on.whole();
      on.changed(reply.rows);
      for (const change of pending) {
        if (!apply(change)) return watch();
      }
      on.draw();
      // Checkpoint once per subscription, never per streaming event, and after
      // the inbox has painted: copying every row holds the page.
      if (reset || reply.rows.length || reply.removed.length || pending.length) setTimeout(keep, 300);
    } catch (err) {
      if (mine !== run) return;
      held = null;
      if (err.kind === "disconnected") return;   // the next welcome asks again
      status = "error";
      error = err.message || "Request failed";
      on.draw();
    }
  }

  function keep() {
    if (status !== "ready") return;
    const all = [...rows.values()];
    storage.save("inbox", {rows: all.filter(row => !isSettled(row))});
    storage.save("board", {generation, revision, rows: all});
  }

  // Whether CHANGE is taken, or was before; else one is missing.
  function apply(change) {
    if (change.stale || revision == null) return false;
    if (change.revision <= revision) return true;
    if (change.revision !== revision + 1) return false;
    put(change.rows, change.removed);
    revision = change.revision;
    on.changed(change.rows);
    return true;
  }

  function notify(change) {
    if (held) held.push(change);
    else if (apply(change)) on.drawSoon();
    else watch();
  }

  return {
    rows, put, welcome, watch, notify,
    labels: names,
    index: () => index ??= indexRows(rows, names()),
    get status() { return status; },
    get error() { return error; },
    // Whether these are the sessions as they are now, none still to come.
    get current() { return status === "ready" && !held; },
  };
}
