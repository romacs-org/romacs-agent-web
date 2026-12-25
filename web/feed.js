// The list of sessions, as Romacs has it: read whole or from the revision
// saved here, then kept by its notifications, each one revision further.

import {cached, save} from "./cache.js";
import {indexRows} from "./list.js";

const usable = saved => saved && Number.isSafeInteger(saved.revision)
  && Array.isArray(saved.rows) && saved.rows.every(row => typeof row?.id === "string");

// ON hears `whole' once every session is here, `changed' with the rows that
// came, `draw' and, for a change that can wait its turn, `drawSoon', and
// `failed' with why a refresh did not come.
export function makeFeed(client, on, storage = {cached, save}) {
  const rows = new Map();          // id -> row; only `put' changes it
  let index = null;                // what the inbox derives from the rows, until one changes
  let status = "loading", error = null;
  let revision = null, generation = null;
  let run = 0;                     // the subscription that counts: a later one replaces it
  let held = null;                 // changes that came while one was read
  let checkpoint = storage.cached("board");

  function put(changed = [], removed = [], reset = false) {
    index = null;
    if (reset) rows.clear();
    for (const row of changed) rows.set(row.id, row);
    for (const id of removed) rows.delete(typeof id === "string" ? id : id.id);
  }

  // A service said hello, serving GENERATION: whether it is another than
  // these rows came from, so that nothing held is a base to go on from.
  async function welcome(serving) {
    if (checkpoint) {
      const saved = await checkpoint;
      checkpoint = null;
      if (usable(saved) && saved.generation === serving) {
        put(saved.rows);
        ({generation, revision} = saved);
      }
    }
    if (serving === generation) return false;
    put([], [], true);
    status = "loading"; revision = null; generation = serving;
    return true;
  }

  async function watch() {
    const mine = ++run;
    held = [];
    if (status !== "ready") {
      status = "loading"; error = null;
      on.draw();
    }
    const base = revision != null ? {since: revision, generation} : {};
    try {
      const reply = await client.paged("agents/sessions.watch", base, ["rows", "removed"]);
      if (mine !== run) return;
      const reset = reply.reset || revision == null;
      put(reply.rows, reply.removed, reset);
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
      status = "error";
      error = err.message || "Request failed";
      if (rows.size) on.failed(error);
      on.draw();
    }
  }

  function keep() {
    if (status === "ready") storage.save("board", {generation, revision, rows: [...rows.values()]});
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
    index: () => index ??= indexRows(rows),
    get status() { return status; },
    get error() { return error; },
    // Whether these are the sessions as they are now, none still to come.
    get current() { return status === "ready" && !held; },
  };
}
