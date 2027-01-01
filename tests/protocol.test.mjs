import assert from "node:assert/strict";
import test from "node:test";

test("session pages retain queue and answering entries alongside pending requests", async () => {
  globalThis.localStorage = {getItem: () => "test", setItem() {}};
  globalThis.location = {protocol: "https:", host: "localhost"};
  const requests = [];
  let socket;
  globalThis.WebSocket = class {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    constructor() { socket = this; this.readyState = 1; }
    send(data) {
      const {id, method, params} = JSON.parse(data);
      requests.push([method, params]);
      const result = {
        "agents/hello": {version: [1, 1]},
        "agents/session.open": {revision: 0, pending: ["p"], queue: ["first"], more: "next"},
        "agents/page": {queue: ["second"], answering: [{id: "p"}], more: null},
      }[method];
      queueMicrotask(() => this.onmessage({data: JSON.stringify({id, result})}));
    }
    close() { this.onclose?.(); }
  };
  const {connect} = await import("../web/protocol.js");
  const client = connect({onState() {}, onWelcome() {}});
  await socket.onopen();
  const result = await client.paged("agents/session.open", {id: "s"}, ["pending", "queue", "answering"]);
  assert.deepEqual(requests.slice(1), [["agents/session.open", {id: "s"}], ["agents/page", {more: "next"}]]);
  assert.deepEqual(result, {revision: 0, pending: ["p"], queue: ["first", "second"], answering: [{id: "p"}], more: null});
  client.close();
});

test("blocked site storage still allows startup and in-memory pins", async () => {
  const blocked = () => { throw new Error("storage disabled"); };
  globalThis.localStorage = {getItem: blocked, setItem: blocked};
  await import("../web/protocol.js?blocked");
  const {pinned, togglePin} = await import("../web/pins.js?blocked");
  togglePin("session", "abc");
  assert.ok(pinned("session", "abc"));
});

test("completion deadlines expire independently and release timers on reply and close", async t => {
  let socket;
  globalThis.location = {protocol: "https:", host: "localhost"};
  globalThis.WebSocket = class {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    constructor() { socket = this; this.readyState = 1; }
    send(data) { this.last = JSON.parse(data); }
    reply(id, result) { this.onmessage({data: JSON.stringify({id, result})}); }
    close() { this.onclose?.(); }
  };
  const {connect} = await import("../web/protocol.js");
  const client = connect({onState() {}, onWelcome() {}});
  const hello = socket.onopen();
  assert.ok(socket.last.params.capabilities.includes("complete"));
  socket.reply(socket.last.id, {});
  await hello;

  t.mock.timers.enable({apis: ["setTimeout"]});
  const clear = t.mock.method(globalThis, "clearTimeout");
  const complete = () => client.request("agents/complete", {id: "s", trigger: "@", query: ""}, 100);
  const expired = assert.rejects(complete(), {kind: "timeout"});
  const late = socket.last.id;
  t.mock.timers.tick(100);
  await expired;
  const next = complete();
  socket.reply(late, "obsolete");
  assert.equal(clear.mock.callCount(), 0);
  socket.reply(socket.last.id, "current");
  assert.equal(await next, "current");
  assert.equal(clear.mock.callCount(), 1);
  const disconnected = assert.rejects(complete(), {kind: "disconnected"});
  client.close();
  await disconnected;
  assert.equal(clear.mock.callCount(), 3);
});

test("waking replaces a socket that says it is open but no longer answers", async t => {
  const sockets = [], states = [];
  globalThis.location = {protocol: "https:", host: "localhost"};
  globalThis.WebSocket = class {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    constructor() { sockets.push(this); this.readyState = 1; }
    send(data) { this.last = JSON.parse(data); }
    refuse() { this.onmessage({data: JSON.stringify({id: this.last.id, error: {message: "No such method", data: {kind: "unknown-method"}}})}); }
    close() { this.closed = true; }
  };
  const {connect} = await import("../web/protocol.js");
  t.mock.timers.enable({apis: ["setTimeout"]});
  const client = connect({onState: state => states.push(state), onWelcome() {}});
  const hello = sockets[0].onopen();
  sockets[0].onmessage({data: JSON.stringify({id: sockets[0].last.id, result: {version: [1, 1]}})});
  await hello;

  const answered = client.wake();
  assert.equal(sockets[0].last.method, "agents/ping");
  sockets[0].refuse();
  await answered;
  assert.equal(sockets.length, 1, "a refusal is an answer");

  const lost = assert.rejects(client.request("agents/send", {}), {kind: "disconnected"});
  const silent = client.wake();
  t.mock.timers.tick(5000);
  await silent;
  await lost;
  assert.ok(sockets[0].closed);
  assert.deepEqual(states, ["connecting", "open", "closed", "connecting"]);
  client.close();
});

test("waking replaces a socket wedged in CONNECTING or CLOSING immediately", async t => {
  const sockets = [], states = [];
  globalThis.location = {protocol: "https:", host: "localhost"};
  globalThis.WebSocket = class {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    constructor() { sockets.push(this); this.readyState = 0; }
    send() {}
    close() { this.closed = true; }
  };
  const {connect} = await import("../web/protocol.js");
  t.mock.timers.enable({apis: ["setTimeout"]});
  const client = connect({onState: state => states.push(state), onWelcome() {}});
  await client.wake();
  assert.equal(sockets.length, 2);
  assert.ok(sockets[0].closed && !sockets[1].closed);
  assert.deepEqual(states, ["connecting", "closed", "connecting"]);

  sockets[1].readyState = 2;
  await client.wake();
  assert.equal(sockets.length, 3);
  assert.ok(sockets[1].closed && !sockets[2].closed);
  client.close();
});

test("stalled connect or hello times out and reconnects automatically", async t => {
  const sockets = [], states = [];
  globalThis.location = {protocol: "https:", host: "localhost"};
  globalThis.WebSocket = class {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    constructor() { sockets.push(this); this.readyState = 0; }
    send() {}
    close() { this.closed = true; }
  };
  const {connect} = await import("../web/protocol.js");
  t.mock.timers.enable({apis: ["setTimeout"]});
  const client = connect({onState: state => states.push(state), onWelcome() {}});
  t.mock.timers.tick(10000);
  assert.equal(sockets.length, 2);
  assert.ok(sockets[0].closed && !sockets[1].closed);
  assert.deepEqual(states, ["connecting", "closed", "connecting"]);
  client.close();
});

test("a hello left waiting on a dropped socket leaves its successor alone", async t => {
  const sockets = [], states = [];
  globalThis.location = {protocol: "https:", host: "localhost"};
  globalThis.WebSocket = class {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    constructor() { sockets.push(this); this.readyState = 1; }
    send() {}
    close() { this.closed = true; }
  };
  const {connect} = await import("../web/protocol.js");
  t.mock.timers.enable({apis: ["setTimeout"]});
  const client = connect({onState: state => states.push(state), onWelcome() {}});
  const hello = sockets[0].onopen();
  const silent = client.wake();
  t.mock.timers.tick(5000);
  await silent;
  await hello;
  assert.equal(sockets.length, 2);
  assert.ok(sockets[0].closed && !sockets[1].closed);
  assert.deepEqual(states, ["connecting", "closed", "connecting"]);
  client.close();
});
