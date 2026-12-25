// Reusable fake Romacs Agents Protocol (romacs-agents/1) fixture for
// Playwright WebSocket routing (`page.routeWebSocket`). All state is synthetic
// and isolated per instance — never touches live services or user data.

const clone = value => structuredClone(value);

function splitTurns(units) {
  const turns = [];
  for (const unit of units) {
    const startsTurn = unit.events.some(event => event.type === "input" || event.type === "incoming");
    if (!turns.length || startsTurn) turns.push([unit]);
    else turns[turns.length - 1].push(unit);
  }
  return turns;
}

export function createSampleFixture() {
  const now = Math.floor(Date.now() / 1000);
  return {
    generation: "fake-gen-1",
    providers: [
      {
        name: "claude",
        models: [
          {id: "sonnet-4", label: "Sonnet 4", efforts: ["low", "medium", "high"]},
          {id: "opus-4", label: "Opus 4", efforts: ["medium", "high"]},
        ],
      },
      {
        name: "codex",
        models: [
          {id: "gpt-5", label: "GPT-5", efforts: ["medium", "high"]},
        ],
      },
    ],
    projects: [
      {cwd: "/tmp/demo/alpha", last_time: now - 30},
      {cwd: "/tmp/demo/beta", last_time: now - 120},
    ],
    sessions: [
      {
        row: {
          id: "sess-claude",
          title: "Audit routing",
          cwd: "/tmp/demo/alpha",
          key: "working",
          activity: "Inspecting tests",
          harness: "claude",
          provider: "claude",
          model: "sonnet-4",
          effort: "medium",
          last_time: now - 20,
          workers: {seq: 12, running: ["agent-1"]},
        },
        cursor: {seq: 12, epoch: "ep-claude", adapter: "v1"},
        units: [
          {seq: 1, events: [{type: "input", text: "Earlier turn one"}]},
          {seq: 2, events: [{type: "delta", text: "Earlier answer one."}, {type: "message-end"}, {type: "done"}]},
          {seq: 3, events: [{type: "input", text: "Turn two check"}]},
          {seq: 4, events: [{type: "delta", text: "Turn two reply."}, {type: "message-end"}, {type: "done"}]},
          {seq: 5, events: [{type: "input", text: "Turn three check"}]},
          {seq: 6, events: [{type: "delta", text: "Turn three reply."}, {type: "message-end"}, {type: "done"}]},
          {seq: 10, events: [{type: "input", text: "Check routing behavior"}]},
          {seq: 11, events: [{type: "tool", id: "agent-1", state: "started", name: "Agent", input: {description: "Verify routes"}}]},
          {seq: 12, events: [{type: "delta", text: "Inspecting route definitions now."}]},
        ],
        workflows: [
          {
            id: "wf-1",
            total: 3,
            finished: 2,
            workers: [
              {id: "w-1", title: "Lint pass", phase: "check", activity: "Read", updated: now - 15},
            ],
          },
        ],
      },
      {
        row: {
          id: "sess-child",
          parent: "sess-claude",
          title: "Verify fixtures",
          cwd: "/tmp/demo/alpha",
          key: "approval",
          activity: "Waiting on check",
          harness: "codex",
          provider: "codex",
          model: "gpt-5",
          effort: "high",
          last_time: now - 10,
          workers: {seq: 2, running: []},
        },
        cursor: {seq: 2, epoch: "ep-child", adapter: "v1"},
        units: [
          {seq: 1, events: [{type: "input", text: "Verify fixture isolation"}]},
          {seq: 2, events: [{type: "delta", text: "Fixture isolation confirmed."}, {type: "message-end"}, {type: "done"}]},
        ],
      },
      {
        row: {
          id: "sess-done",
          title: "Release checklist",
          cwd: "/tmp/demo/beta",
          key: "completed",
          harness: "codex",
          provider: "codex",
          model: "gpt-5",
          effort: "medium",
          last_time: now - 90,
          workers: {seq: 2, running: []},
        },
        cursor: {seq: 2, epoch: "ep-done", adapter: "v1"},
        units: [
          {seq: 1, events: [{type: "input", text: "Prepare release notes"}]},
          {seq: 2, events: [{type: "delta", text: "Release notes are ready."}, {type: "message-end"}, {type: "done"}]},
        ],
      },
      {
        row: {
          id: "sess-settled",
          title: "Archived cleanup",
          cwd: "/tmp/demo/beta",
          key: "settled",
          harness: "claude",
          provider: "claude",
          model: "sonnet-4",
          effort: "low",
          last_time: now - 3600,
          workers: {seq: 2, running: []},
        },
        cursor: {seq: 2, epoch: "ep-settled", adapter: "v1"},
        units: [
          {seq: 1, events: [{type: "input", text: "Clean old notes"}]},
          {seq: 2, events: [{type: "delta", text: "Archived cleanup finished."}, {type: "message-end"}, {type: "done"}]},
        ],
      },
    ],
  };
}

export class FakeRelay {
  constructor(seed = createSampleFixture(), options = {}) {
    const data = clone(seed);
    this.generation = data.generation || "fake-gen-1";
    this.providers = data.providers || [];
    this.projects = data.projects || [];
    this.listRevision = data.listRevision ?? 1;
    this.autoReply = options.autoReply ?? true;
    this.onSend = options.onSend || null;
    this.complete = options.complete;
    this.requests = [];
    this.sockets = new Set();
    this.openSessionId = null;
    this.nextCreated = 1;
    this.nextQueueId = 1;
    this.sessions = new Map();
    this.workflows = new Map();

    for (const entry of data.sessions || []) {
      const row = entry.row;
      const units = entry.units || [];
      const maxSeq = units.reduce((max, u) => Math.max(max, u.seq), 0);
      this.sessions.set(row.id, {
        row,
        previousKey: row.key === "settled" ? "completed" : row.key,
        cursor: entry.cursor || {seq: maxSeq, epoch: `ep-${row.id}`, adapter: "v1"},
        units,
        pending: new Map((entry.pending || []).map(req => [req.handle.id, req])),
        answering: new Set(entry.answering || []),
        queue: entry.queue || [],
        revision: entry.revision ?? 0,
        historyUnsupported: Boolean(entry.historyUnsupported),
      });
      if (entry.workflows) this.workflows.set(row.id, entry.workflows);
    }
  }

  attachSocket(ws) {
    this.sockets.add(ws);
    ws.onClose(() => {
      this.sockets.delete(ws);
    });
    ws.onMessage(raw => {
      const msg = JSON.parse(typeof raw === "string" ? raw : raw.toString("utf8"));
      this.handleRpc(ws, msg);
    });
  }

  calls(method) {
    return this.requests.filter(req => !method || req.method === method);
  }

  getWorkflows(sessionId) {
    return clone(this.workflows.get(sessionId) || []);
  }

  setWorkflows(sessionId, runs) {
    this.workflows.set(sessionId, clone(runs));
  }

  notify(method, params) {
    const payload = JSON.stringify({jsonrpc: "2.0", method, params});
    for (const ws of this.sockets) ws.send(payload);
  }

  pushSessionChange(changedRows = [], removed = []) {
    this.listRevision += 1;
    this.notify("agents/sessions.changed", {
      revision: this.listRevision,
      rows: clone(changedRows),
      removed: clone(removed),
      stale: false,
    });
  }

  pushEvent(sessionId, events, {seq} = {}) {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Unknown session: ${sessionId}`);
    const nextSeq = seq ?? session.cursor.seq + 1;
    const unit = {seq: nextSeq, events: clone(events)};
    session.cursor.seq = Math.max(session.cursor.seq, nextSeq);
    session.units.push(unit);
    if (this.openSessionId === sessionId) {
      session.revision += 1;
      this.notify("agents/event", {
        session: sessionId,
        revision: session.revision,
        seq: nextSeq,
        events: clone(events),
      });
    }
    return unit;
  }

  pushRowChange(sessionId, patch) {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Unknown session: ${sessionId}`);
    session.row = {...session.row, ...clone(patch)};
    if (this.openSessionId === sessionId) {
      session.revision += 1;
      this.notify("agents/session.changed", {
        session: sessionId,
        revision: session.revision,
        row: clone(session.row),
      });
    }
    this.pushSessionChange([session.row]);
  }

  pushPending(sessionId, request) {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Unknown session: ${sessionId}`);
    session.pending.set(request.handle.id, clone(request));
    if (this.openSessionId === sessionId) {
      session.revision += 1;
      this.notify("agents/pending.added", {
        session: sessionId,
        revision: session.revision,
        request: clone(request),
      });
    }
  }

  closeSockets() {
    for (const ws of [...this.sockets]) ws.close();
  }

  handleRpc(ws, msg) {
    const {id, method, params = {}} = msg;
    this.requests.push({method, params: clone(params)});
    const reply = result => ws.send(JSON.stringify({jsonrpc: "2.0", id, result}));
    const fail = (message, kind, code = -32000) =>
      ws.send(JSON.stringify({jsonrpc: "2.0", id, error: {code, message, data: {kind}}}));

    switch (method) {
      case "agents/hello":
        return reply({
          protocol: "romacs-agents",
          version: [1, 1],
          capabilities: this.complete && params.capabilities?.includes("complete") ? ["complete"] : [],
          server: {name: "fake-romacs", version: "1", generation: this.generation},
        });

      case "agents/complete":
        if (this.complete) return this.complete(params, reply);
        return fail("Completion unavailable", "unknown-method", -32601);

      case "agents/providers.list":
        return reply({providers: clone(this.providers), more: null});

      case "agents/projects.list":
        return reply({projects: clone(this.projects), more: null});

      case "agents/sessions.watch": {
        const incremental = params.since != null && params.generation === this.generation && params.since === this.listRevision;
        const rows = incremental ? [] : [...this.sessions.values()].map(s => clone(s.row));
        return reply({
          revision: this.listRevision,
          reset: !incremental,
          rows,
          removed: [],
          more: null,
        });
      }

      case "agents/session.open": {
        const session = this.sessions.get(params.id);
        if (!session) return fail("Session not found", "not-found");
        this.openSessionId = session.row.id;
        return reply({
          cursor: clone(session.cursor),
          row: clone(session.row),
          pending: [...session.pending.values()].map(clone),
          answering: [...session.answering].map(handleId => ({id: handleId})),
          queue: clone(session.queue),
          revision: session.revision,
          more: null,
        });
      }

      case "agents/session.close": {
        if (this.openSessionId === params.id) this.openSessionId = null;
        return reply({ok: true});
      }

      case "agents/session.history": {
        const session = this.sessions.get(params.id);
        if (!session) return fail("Session not found", "not-found");
        if (session.historyUnsupported) {
          return fail("History is not served for this session", "unsupported", -32013);
        }
        const upto = params.upto ?? session.cursor.seq;
        const eligible = session.units.filter(u => u.seq <= upto);
        let units;
        let from = null;
        if (params.after != null) {
          units = eligible.filter(u => u.seq > params.after);
        } else {
          const turns = splitTurns(eligible);
          const count = Math.max(1, params.turns || 3);
          const slice = turns.slice(-count);
          units = slice.flat();
          if (turns.length > count && units.length) from = units[0].seq;
        }
        return reply({
          cursor: {...clone(session.cursor), seq: upto},
          units: clone(units),
          from,
          reset: false,
          more: null,
        });
      }

      case "agents/send": {
        const session = this.sessions.get(params.id);
        if (!session) return fail("Session not found", "not-live");
        const mode = params.mode || "now";
        if (mode === "next") {
          const item = {id: `q-${this.nextQueueId++}`, text: params.text};
          session.queue.push(item);
          reply({state: "queued"});
          queueMicrotask(() => {
            if (this.openSessionId !== session.row.id) return;
            session.revision += 1;
            this.notify("agents/queue.changed", {
              session: session.row.id,
              revision: session.revision,
              added: [clone(item)],
              removed: [],
            });
          });
          return;
        }
        reply({state: "written"});
        if (this.onSend) {
          queueMicrotask(() => this.onSend(params, session, this));
        } else if (this.autoReply) {
          queueMicrotask(() => {
            this.pushEvent(session.row.id, [{type: "input", text: params.text}]);
            this.pushEvent(session.row.id, [
              {type: "delta", text: `Ack: ${params.text}`},
              {type: "message-end"},
              {type: "done", duration: 3, time: Math.floor(Date.now() / 1000)},
            ]);
          });
        }
        return;
      }

      case "agents/start": {
        const id = `sess-new-${this.nextCreated++}`;
        const now = Math.floor(Date.now() / 1000);
        const provider = params.provider || "claude";
        const model = params.model || "sonnet-4";
        const effort = params.effort || "";
        const row = {
          id,
          title: params.prompt.slice(0, 48),
          cwd: params.cwd,
          key: "completed",
          harness: provider,
          provider,
          model,
          effort,
          last_time: now,
          workers: {seq: 2, running: []},
        };
        const units = [
          {seq: 1, events: [{type: "input", text: params.prompt}]},
          {seq: 2, events: [{type: "delta", text: `Started: ${params.prompt}`}, {type: "message-end"}, {type: "done"}]},
        ];
        this.sessions.set(id, {
          row,
          previousKey: "completed",
          cursor: {seq: 2, epoch: `ep-${id}`, adapter: "v1"},
          units,
          pending: new Map(),
          answering: new Set(),
          queue: [],
          revision: 0,
          historyUnsupported: false,
        });
        this.pushSessionChange([row]);
        return reply({id});
      }

      case "agents/settle": {
        const session = this.sessions.get(params.id);
        if (!session) return reply({state: "gone"});
        if (params.on) {
          if (session.row.key !== "settled") session.previousKey = session.row.key;
          session.row = {...session.row, key: "settled"};
        } else {
          session.row = {...session.row, key: session.previousKey || "completed"};
        }
        reply({state: "applied"});
        this.pushSessionChange([session.row]);
        return;
      }

      case "agents/rename": {
        const session = this.sessions.get(params.id);
        if (!session) return reply({state: "gone"});
        reply({state: "applied"});
        this.pushRowChange(session.row.id, {title: params.title});
        return;
      }

      case "agents/select": {
        const session = this.sessions.get(params.id);
        if (!session) return fail("Session not found", "not-found");
        reply({state: "applied"});
        this.pushRowChange(session.row.id, {
          ...(params.model ? {model: params.model} : {}),
          ...(params.effort ? {effort: params.effort} : {}),
        });
        return;
      }

      case "agents/answer": {
        const session = this.sessions.get(params.id);
        if (!session || !session.pending.has(params.handle?.id)) {
          return fail("Request already answered", "request-gone");
        }
        session.pending.delete(params.handle.id);
        reply({state: "applied"});
        if (this.openSessionId === session.row.id) {
          session.revision += 1;
          this.notify("agents/pending.resolved", {
            session: session.row.id,
            revision: session.revision,
            handle: params.handle,
          });
        }
        return;
      }

      case "agents/interrupt":
        return reply({state: "applied"});

      default:
        return fail(`Unknown method: ${method}`, "unknown-method", -32601);
    }
  }
}
