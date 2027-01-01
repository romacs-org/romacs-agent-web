// The Romacs agents protocol (romacs-agents/1) over the server's WebSocket.
// One connection: JSON-RPC requests answered by id, notifications handed to
// `onNotify`.  A dropped or stalled connection reconnects with backoff and
// says hello again; `onWelcome` runs after each hello so the app re-subscribes.

export const uuid = () => crypto.randomUUID();

const CONNECT_TIMEOUT = 10000;
const WAKE_PING_TIMEOUT = 5000;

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
  let current = null, next = 0, delay = 500, closed = false, retry = null;
  const waiting = new Map();

  function rejectWaiting() {
    for (const {reject, timer} of waiting.values()) {
      clearTimeout(timer);
      reject(new RpcError({message: "disconnected", data: {kind: "disconnected"}}));
    }
    waiting.clear();
  }

  function clearConnectTimer(attempt) {
    if (!attempt?.timer) return;
    clearTimeout(attempt.timer);
    attempt.timer = null;
  }

  function open() {
    clearTimeout(retry);
    retry = null;
    const scheme = location.protocol === "https:" ? "wss:" : "ws:";
    const socket = new WebSocket(`${scheme}//${location.host}/agents`);
    const attempt = current = {socket, timer: null, ready: false, probing: null};
    let failed = false;
    onState("connecting");
    // Bound both the WebSocket handshake and the initial agents/hello reply so
    // a stalled mobile radio or DERP switch never hangs on "Connecting…".
    attempt.timer = setTimeout(() => {
      if (current === attempt && !attempt.ready) drop();
    }, CONNECT_TIMEOUT);
    socket.onopen = async () => {
      if (current !== attempt) return;
      try {
        const welcome = await request("agents/hello", {
          protocol: "romacs-agents", version: [1, 1],
          client: {name: "romacs-web", version: "1", instance}, capabilities: ["complete"],
        });
        if (current !== attempt) return;
        clearConnectTimer(attempt);
        attempt.ready = true;
        delay = 500;
        onState("open");
        onWelcome(welcome);
      } catch (err) {
        if (current !== attempt) return;  // Dropped: its successor has begun.
        clearConnectTimer(attempt);
        failed = true;
        onState("failed", err);
        socket.close();
      }
    };
    socket.onmessage = ({data}) => {
      if (current !== attempt) return;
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
      if (current !== attempt) return;
      clearConnectTimer(attempt);
      rejectWaiting();
      if (closed) return;
      if (!failed) onState("closed");
      retry = setTimeout(open, delay);
      delay = Math.min(delay * 2, 10000);
    };
  }

  function request(method, params, timeoutMs) {
    const socket = current?.socket;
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

  // Reconnect at once, as when the page comes back to the foreground or the
  // network changes.  Replace sockets wedged in CONNECTING/CLOSING immediately;
  // probe an OPEN socket with agents/ping and replace it if silent.
  async function wake() {
    if (closed) return;
    if (!current || current.socket.readyState === WebSocket.CLOSED) return reopen();
    if (current.socket.readyState !== WebSocket.OPEN) return drop();
    const asked = current;
    if (!asked.probing) {
      asked.probing = request("agents/ping", {}, WAKE_PING_TIMEOUT)
        .catch(failure => failure)
        .finally(() => { asked.probing = null; });
    }
    const err = await asked.probing;
    if (err?.kind === "timeout" && asked === current) drop();
  }

  function reopen() {
    clearTimeout(retry);
    retry = null;
    delay = 500;
    open();
  }

  // A dead socket's own close can take as long to come as its answer.
  function drop() {
    const stale = current;
    if (stale) {
      clearConnectTimer(stale);
      stale.socket.onopen = stale.socket.onmessage = stale.socket.onclose = null;
      stale.socket.close();
    }
    rejectWaiting();
    if (!closed) onState("closed");
    reopen();
  }

  open();
  return {
    request, command, paged, wake,
    close() {
      closed = true;
      clearTimeout(retry);
      clearConnectTimer(current);
      current?.socket.close();
    },
  };
}
