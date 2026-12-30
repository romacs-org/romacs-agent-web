// The Romacs agents protocol (romacs-agents/1) over the relay's WebSocket.
// One connection: JSON-RPC requests answered by id, notifications handed to
// `onNotify`.  A dropped connection reconnects with backoff and says hello
// again; `onWelcome` runs after each hello so the app re-subscribes.

export const uuid = () => crypto.randomUUID();

function clientInstance() {
  const id = uuid();
  try {
    const saved = localStorage.getItem("romacs-instance");
    if (saved) return saved;
    localStorage.setItem("romacs-instance", id);
  } catch {
    // Reconnects still share this page's ID.
  }
  return id;
}

const instance = clientInstance();

class RpcError extends Error {
  constructor(error) {
    super(error.message || "request failed");
    this.code = error.code;
    this.kind = error.data && error.data.kind;
  }
}

export function connect({onWelcome, onNotify, onState}) {
  let socket = null, next = 0, delay = 500, closed = false, retry = null;
  const waiting = new Map();

  function open() {
    const scheme = location.protocol === "https:" ? "wss:" : "ws:";
    const mine = socket = new WebSocket(`${scheme}//${location.host}/agents`);
    let failed = false;
    onState("connecting");
    socket.onopen = async () => {
      try {
        const welcome = await request("agents/hello", {
          protocol: "romacs-agents", version: [1, 1],
          client: {name: "romacs-web", version: "1", instance}, capabilities: ["complete"],
        });
        if (mine !== socket) return;
        delay = 500;
        onState("open");
        onWelcome(welcome);
      } catch (err) {
        if (mine !== socket) return;  // Dropped: its successor has begun.
        failed = true;
        onState("failed", err);
        socket.close();
      }
    };
    socket.onmessage = ({data}) => {
      const message = JSON.parse(data);
      if (message.id != null && waiting.has(message.id)) {
        const {resolve, reject, timer} = waiting.get(message.id);
        clearTimeout(timer);
        waiting.delete(message.id);
        if (message.error) reject(new RpcError(message.error));
        else resolve(message.result);
      } else if (message.method) {
        onNotify(message.method, message.params || {});
      }
    };
    socket.onclose = () => {
      for (const {reject, timer} of waiting.values()) {
        clearTimeout(timer);
        reject(new RpcError({message: "disconnected", data: {kind: "disconnected"}}));
      }
      waiting.clear();
      if (closed) return;
      if (!failed) onState("closed");
      retry = setTimeout(open, delay);
      delay = Math.min(delay * 2, 10000);
    };
  }

  function request(method, params, timeoutMs) {
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new RpcError({message: "not connected", data: {kind: "disconnected"}}));
    }
    const id = ++next;
    socket.send(JSON.stringify({jsonrpc: "2.0", id, method, params}));
    return new Promise((resolve, reject) => {
      const timer = timeoutMs == null ? undefined : setTimeout(() => {
        waiting.delete(id);
        reject(new RpcError({message: "request timed out", data: {kind: "timeout"}}));
      }, timeoutMs);
      waiting.set(id, {resolve, reject, timer});
    });
  }

  // Commands carry a client id, so a repeat gets the first outcome.
  const command = (method, params) => request(method, {cid: uuid(), ...params});

  // Every reply that says `more` continues with agents/page under KEY.
  // ONFIRST may use the first page while the rest comes.
  async function paged(method, params, key, onFirst) {
    const first = await request(method, params);
    const fields = [key].flat();
    for (const field of fields) first[field] ??= [];
    let more = first.more;
    if (more) onFirst?.(first);
    while (typeof more === "string") {
      const page = await request("agents/page", {more});
      for (const field of fields) first[field].push(...(page[field] || []));
      more = page.more;
    }
    return {...first, more: null};
  }

  // Reconnect at once, as when the page comes back to the foreground.  A
  // phone's sleep can leave a socket that says it is open and hears nothing:
  // the service refuses `agents/ping' at once, and any answer shows it lives.
  // A busy host can take many seconds over it.
  async function wake() {
    if (socket.readyState === WebSocket.CLOSED) return reopen();
    if (socket.readyState !== WebSocket.OPEN) return;
    const asked = socket;
    const err = await request("agents/ping", {}, 20000).catch(failure => failure);
    if (err?.kind === "timeout" && asked === socket) drop();
  }

  function reopen() {
    clearTimeout(retry);
    delay = 500;
    open();
  }

  // A dead socket's own close can take as long to come as its answer.
  function drop() {
    const {onclose} = socket;
    socket.onopen = socket.onmessage = socket.onclose = null;
    socket.close();
    onclose();
    reopen();
  }

  open();
  return {request, command, paged, wake, close() { closed = true; socket.close(); }};
}
