import assert from "node:assert/strict";
import test from "node:test";

test("session pages retain queue and answering entries alongside pending requests", async () => {
  globalThis.localStorage = {getItem: () => "test", setItem() {}};
  globalThis.location = {protocol: "https:", host: "localhost"};
  const requests = [];
  let socket;
  globalThis.WebSocket = class {
    static OPEN = 1;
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
  };
  const {connect} = await import("../web/protocol.js");
  const client = connect({onState() {}, onWelcome() {}});
  await socket.onopen();
  const result = await client.paged("agents/session.open", {id: "s"}, ["pending", "queue", "answering"]);
  assert.deepEqual(requests.slice(1), [["agents/session.open", {id: "s"}], ["agents/page", {more: "next"}]]);
  assert.deepEqual(result, {revision: 0, pending: ["p"], queue: ["first", "second"], answering: [{id: "p"}], more: null});
});
