import {createWorkers, applyWorkerEvent, reconcileWorkers, runningWorkers} from "./workers.js";

const TURNS = 3;  // read at first, and by each Earlier
const KEPT = 8;   // histories, at most 4000 units each
const SPAN = 4000;   // the most records Romacs reads after a place

const compatible = (a, b) => a && b && a.epoch === b.epoch && a.adapter === b.adapter;

export async function loadHistory(readHistory, params) {
  try {
    const history = await readHistory(params);
    return {
      units: history.units || [],
      from: history.from ?? null,
      reset: !!history.reset,
      unsupported: false,
    };
  } catch (err) {
    if (err && err.kind === "unsupported") {
      return {units: [], from: null, reset: false, unsupported: true};
    }
    throw err;
  }
}

export function mergeOpenedSession(prev, reply, history) {
  const sameEpoch = !!(
    prev &&
    prev.cursor &&
    reply.cursor &&
    compatible(prev.cursor, reply.cursor) && prev.seq <= reply.cursor.seq
  );
  if (history.unsupported) {
    return {
      cursor: reply.cursor,
      units: sameEpoch ? [...prev.units] : [],
      from: null,
      seq: sameEpoch ? Math.max(prev.seq, reply.cursor.seq) : reply.cursor.seq,
      historyUnsupported: true,
    };
  }
  return {
    cursor: reply.cursor,
    units: history.units,
    from: history.from,
    seq: reply.cursor.seq,
    historyUnsupported: false,
  };
}

// One subscription. State is live as soon as the open pages arrive.
// The immutable history prefix can arrive later, even after a live turn.
export class Session {
  constructor(id, row, changed = () => {}) {
    this.id = id;
    this.changed = changed;
    this.units = [];
    this.pending = new Map();
    this.queue = [];
    this.held = [];
    this.joined = false;   // whether `units' has the history, too
    this.workers = createWorkers();
    this.updateRow(row);
  }

  get running() { return runningWorkers(this.workers); }

  updateRow(row) {
    this.row = row;
    this.workers = reconcileWorkers(this.workers, row?.workers);
  }

  async start(client, previous, recent) {
    this.held = [];   // what came before this subscription is not of it
    const opened = client.paged("agents/session.open", {id: this.id}, ["pending", "queue", "answering"]);
    this.askBeside(client, recent?.get(this.id));
    const reply = await opened;
    this.cursor = reply.cursor;
    this.seq = reply.cursor.seq;
    this.revision = reply.revision;
    this.workers = createWorkers();
    this.updateRow(reply.row || this.row);
    this.openWorkers = this.row?.workers;
    for (const request of reply.pending || []) this.pending.set(request.handle.id, request);
    for (const handle of reply.answering || []) this.answering(handle);
    this.queue = reply.queue || [];
    const held = this.held;
    this.held = null;
    for (const [method, params] of held) {
      if (this.notify(method, params) === "reset") return "reset";
    }
    this.changed("ready");
    const history = await this.openHistory(client, recent);
    if (history.reset) return "reset";
    const prefix = mergeOpenedSession(previous, reply, history);
    this.historyUnsupported = prefix.historyUnsupported;
    this.prepend(prefix);
    this.joined = true;
  }

  // Ask for the history with the open, not a round trip after it, so to the
  // session's end wherever that is.  A Romacs before 2026-12-26 has to be told
  // where: it refuses, and `unitsOf' asks again once the open has said.
  askBeside(client, saved) {
    const after = saved?.cursor.seq;
    const params = saved ? {id: this.id, after} : {id: this.id, turns: TURNS};
    const reply = client.paged("agents/session.history", params, "units").catch(err => {
      if (err.kind !== "bad-params") throw err;
    });
    reply.catch(() => {});   // heard where it is read, if the open leads there
    this.beside = {after, reply};
  }

  async unitsOf(client, {upto, after}) {
    const {beside} = this;
    this.beside = null;
    const reply = beside && beside.after === after ? await beside.reply : null;
    if (reply?.cursor?.seq <= upto) return reply;   // else a record came between the two
    const range = after == null ? {upto, turns: TURNS} : {upto, after};
    return client.paged("agents/session.history", {id: this.id, ...range}, "units");
  }

  // Only cache completed history reads. Live approvals, queue and worker
  // state must always come from session.open.
  async openHistory(client, recent) {
    const {seq} = this.cursor;
    const saved = recent?.get(this.id);

    let history;
    if (saved && compatible(saved.cursor, this.cursor) && saved.cursor.seq <= seq) {
      const after = saved.cursor.seq;
      if (after === seq) history = saved.history;
      else if (seq - after <= SPAN) {
        const delta = await this.history(client, seq, after);
        if (!delta.reset && !delta.unsupported && delta.complete) {
          history = {...saved.history, units: [...saved.history.units, ...delta.units]};
        }
      }
    }
    this.resumed = !!history;
    this.reused = history === saved?.history ? history : null;
    history ??= await this.history(client, seq);
    this.complete = history.complete && !history.reset && !history.unsupported;
    if (recent && recent.get(this.id) === saved) {
      recent.delete(this.id);
      if (this.complete) this.checkpoint(recent, this.cursor, history, this.resumed ? saved.top : null);
    }
    return history;
  }

  // Only checkpoint a fully joined history and live stream. Include pages
  // loaded with Earlier so the saved scroll offset has the same origin.
  remember(recent, top) {
    if (!this.complete || this.units.length > 4000) return;
    const cursor = {...this.cursor, seq: this.seq};
    const history = {units: this.units.slice(), from: this.from, complete: true};
    this.checkpoint(recent, cursor, history, top);
  }

  checkpoint(recent, cursor, history, top) {
    if (history.units.length > 4000) return;
    recent.delete(this.id);
    recent.set(this.id, {cursor, history, top});
    if (recent.size <= KEPT) return;
    // One read to its end, if only this, is soon fetched again; a place further up is not found again.
    const [first] = [...recent].find(([, each]) => each.top == null) ?? [...recent][0];
    recent.delete(first);
  }

  // Romacs stops a reply at 8 MiB of units: ask on from there, up to UPTO, for
  // as long as that gets further.  A stretch may hold no units at all.
  async readThrough(client, {upto, after}) {
    const units = [];
    let range = {upto, after}, from;
    for (;;) {
      const reply = await this.unitsOf(client, range), seq = reply.cursor?.seq;
      if (reply.reset || (reply.cursor && !compatible(reply.cursor, this.cursor))) return {reset: true};
      if (from === undefined) from = reply.from ?? null;
      units.push(...reply.units);
      if (!(seq < upto && seq > (range.after ?? -Infinity))) return {units, from, complete: seq === upto};
      range = {upto: Math.min(upto, seq + SPAN), after: seq};
    }
  }

  async history(client, upto, after) {
    let complete = false;
    const result = await loadHistory(async range => {
      const read = await this.readThrough(client, range);
      complete = !!read.complete;
      return read;
    }, {upto, after});
    return {...result, complete};
  }

  async earlier(client) {
    if (this.from == null || this.loading) return;
    this.loading = true;
    try {
      const history = await this.history(client, this.from - 1);
      if (history.reset) return "reset";
      this.complete &&= history.complete;
      this.prepend(history);
      return "history";
    } finally {
      this.loading = false;
    }
  }

  prepend({units, from}) {
    this.units = [...units, ...this.units];
    this.from = from;
    this.workers = createWorkers();
    // The opening roster may be the only start we have for a worker.
    // Seed it after historical starts supply names, before live progress.
    let index = 0;
    while (index < this.units.length && this.units[index].seq <= this.cursor.seq) this.track(this.units[index++]);
    this.workers = reconcileWorkers(this.workers, this.openWorkers);
    for (; index < this.units.length; index++) this.track(this.units[index]);
    this.updateRow(this.row);
  }

  track(unit) {
    for (const event of unit.events) this.workers = applyWorkerEvent(this.workers, event, unit.seq);
  }

  answering(handle) {
    const request = this.pending.get(handle.id);
    if (request) this.pending.set(handle.id, {...request, answering: true});
  }

  notify(method, params) {
    if (this.held) { this.held.push([method, params]); return; }
    if (params.revision != null && this.revision != null) {
      if (params.revision <= this.revision) return;
      if (params.revision !== this.revision + 1) return "reset";
      this.revision = params.revision;
    }
    switch (method) {
      case "agents/event":
        if (params.gap) return "reset";
        if (params.seq <= this.seq) return;
        this.seq = params.seq;
        this.units.push(params);
        this.track(params);
        return this.changed("events", params.events);
      case "agents/session.changed":
        this.updateRow(params.row);
        return this.changed("row");
      case "agents/queue.changed": {
        const removed = new Set(params.removed);
        this.queue = [...this.queue.filter(item => !removed.has(item.id)), ...(params.added || [])];
        return this.changed("queue");
      }
      case "agents/pending.added": this.pending.set(params.request.handle.id, params.request); break;
      case "agents/pending.answering": this.answering(params.handle); break;
      case "agents/pending.taken":
      case "agents/pending.resolved": this.pending.delete(params.handle.id); break;
      default: return;
    }
    this.changed("pending");
  }
}
