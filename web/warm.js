import {Session} from "./session.js";

// A turn that ended, or a question: what comes in between is soon read.
const stateOf = row => [row.done_seq, row.pending].join();

// Fetches the sessions likely to be opened next into RECENT, one at a time, so
// that opening one draws it at once and asks only for its news.  CURRENT is the
// id of the open session, whose one subscription is its own.
export function makeWarm({client, recent, current}) {
  const fetched = new Map();   // id -> how it stood when it was
  const under = new Map();     // id -> done once it is read and its subscription is over
  let wanted = [], running = false;

  // Its history is read when this returns; `under' is done with the close,
  // which is answered after the last notice of this subscription.
  async function fetch(row) {
    const done = Promise.withResolvers();
    fetched.set(row.id, stateOf(row));
    under.set(row.id, done.promise);
    try {
      await new Session(row.id, row).start(client, null, recent);
    } catch {
      // It is only early: opening it asks again, and says what is wrong.
    }
    client.request("agents/session.close", {id: row.id}).catch(() => {}).then(() => {
      under.delete(row.id);
      done.resolve();
    });
  }

  async function run() {
    if (running) return;
    running = true;
    const due = row => fetched.get(row.id) !== stateOf(row) && row.id !== current() && !under.has(row.id);
    for (let row; (row = wanted.find(due));) await fetch(row);
    running = false;
  }

  return {
    want(rows) { wanted = rows; run(); },
    // Settled once ID is not being fetched, undefined if it is not.
    fetching: id => under.get(id),
    forget() { wanted = []; fetched.clear(); },
  };
}
