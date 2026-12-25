// Reading a conversation: waiting for it, following it, and finding one's place again.

import assert from "node:assert/strict";
import {after, before, describe, it} from "node:test";
import {DESKTOP_VIEWPORT, MOBILE_VIEWPORT, createBrowserHarness} from "./harness.mjs";
import {FakeRelay, createSampleFixture} from "./fake-relay.mjs";

async function until(done) {
  for (let i = 0; i < 250; i++) {
    if (done()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail(`never came: ${done}`);
}

const paragraphs = count => "A line of a long reply.\n\n".repeat(count);

describe("reading a conversation", () => {
  let harness;
  before(async () => { harness = await createBrowserHarness(); });
  after(async () => { await harness?.close(); });

  const gap = page => page.locator("#scroller").evaluate(async node => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return node.scrollHeight - node.clientHeight - node.scrollTop;
  });

  async function phone(t, relay = new FakeRelay()) {
    const app = await harness.openApp({viewport: MOBILE_VIEWPORT, hasTouch: true, relay});
    t.after(app.close);
    return app;
  }

  it("shows what an agent says between its tool calls, and folds the thought before it", async t => {
    const {page, relay, assertNoErrors} = await phone(t);
    await page.tap('.row[data-id="sess-done"] .row-body');
    await page.locator("#events .entry.prompt").first().waitFor();
    const think = text => relay.pushEvent("sess-done", [{type: "thinking", text}]);
    think("Weigh the options.\n\n");
    await page.locator("#events .thinking .body", {hasText: /^Weigh the options\.$/}).waitFor();
    think("The parser drops ");
    think("`nil`. I'll fix it.\n\n");
    const said = page.locator("#events .thinking + .entry.text .body");
    await said.getByText("The parser drops nil. I'll fix it.").waitFor();
    assert.equal(await said.locator("code").textContent(), "nil");
    assert.equal(await page.locator("#events .thinking .body").last().textContent(), "Weigh the options.");
    // A thought alone stays folded.
    relay.pushEvent("sess-done", [{type: "message-end"}, {type: "thinking", text: "Only a thought."}]);
    await page.locator("#events .thinking .body", {hasText: "Only a thought."}).waitFor();
    assert.equal(await page.locator("#events .thinking + .entry.text").count(), 1);
    // Said as text, it needs no paragraph of the thought.
    relay.pushEvent("sess-done", [{type: "message-end"}, {type: "thinking", text: "One.\n\nTwo."}, {type: "message-end"}, {type: "delta", text: "Really said."}]);
    await page.locator("#events .entry.text", {hasText: "Really said."}).waitFor();
    assert.match(await page.locator("#events .thinking .body").last().textContent(), /^One\.\s+Two\.$/);
    assert.equal(await page.locator("#events .entry.text", {hasText: /^Two\.$/}).count(), 0);
    assertNoErrors();
  });

  it("says when no history came", async t => {
    const fixture = createSampleFixture();
    fixture.sessions.find(session => session.row.id === "sess-done").units = [];
    const relay = new FakeRelay(fixture), handle = relay.handleRpc.bind(relay);
    relay.handleRpc = (ws, msg) => {
      if (msg.method !== "agents/session.open") return handle(ws, msg);
      const send = ws.send.bind(ws);
      handle({send: data => { const reply = JSON.parse(data); if (reply.result?.cursor) reply.result.cursor.seq = 40; send(JSON.stringify(reply)); }}, msg);
    };
    const {page, assertNoErrors} = await phone(t, relay);
    await page.tap('.row[data-id="sess-done"] .row-body');
    await page.locator("#events").getByText("Romacs sent no history for this session.").waitFor();
    assertNoErrors();
  });

  it("says a conversation is loading, and shows one error however often it is retried", async t => {
    const relay = new FakeRelay(), handle = relay.handleRpc.bind(relay), held = [];
    relay.handleRpc = (ws, msg) => {
      if (msg.method === "agents/session.history" && msg.params.id === "sess-done") held.push([ws, msg]); else handle(ws, msg);
    };
    const fail = () => {
      const [ws, {id}] = held.shift();
      ws.send(JSON.stringify({jsonrpc: "2.0", id, error: {code: -32603, message: "Store unreadable"}}));
    };
    const {page, assertNoErrors} = await phone(t, relay);
    const status = page.locator("#thread-status");
    await until(() => held.length);
    fail();   // fetched ahead: nobody waits for it, so nothing is said
    await page.tap('.row[data-id="sess-done"] .row-body');
    await status.getByText("Loading conversation…").waitFor();
    for (let i = 0; i < 2; i++) {
      await page.waitForFunction(() => document.querySelector("#thread-status .ghosts"));
      await until(() => held.length);
      fail();
      await status.getByText("Store unreadable").waitFor();
      assert.equal(await page.locator("#thread .empty-error").count(), 1);
      assert.equal(await page.textContent("#notice"), "", "the box says it already");
      await status.getByRole("button", {name: "Retry"}).tap();
    }
    await until(() => held.length);
    handle(...held.shift());
    await page.locator("#events .entry.prompt").first().waitFor();
    assert.equal(await status.textContent(), "");
    assertNoErrors();
  });

  it("follows a reply that outgrows the screen, and offers the way back to a reader above", async t => {
    const {page, relay, assertNoErrors} = await phone(t);
    await page.tap('.row[data-id="sess-done"] .row-body');
    await page.locator("#events .entry.turn").waitFor();
    const stream = text => relay.pushEvent("sess-done", [{type: "delta", text}]);
    for (let i = 0; i < 4; i++) {
      stream(paragraphs(40));
      await page.waitForFunction(n => document.querySelectorAll("#events .entry.text:last-child p").length >= n, 40 * (i + 1));
      assert.ok(await gap(page) <= 2, "the end stays in view");
    }
    const latest = page.locator("#latest");
    assert.equal(await latest.isVisible(), false);
    await page.locator("#scroller").evaluate(node => { node.scrollTop -= 60; });
    await latest.waitFor();
    stream("A little.");
    assert.ok(await gap(page) >= 60, "a small step up is not pulled back");
    await latest.tap();
    await page.locator("#scroller").evaluate(node => { node.scrollTop = 200; });
    await latest.waitFor();
    assert.equal(await latest.locator(".news").isVisible(), false);
    stream("More.");
    await latest.locator(".news").waitFor();
    assert.equal(await page.locator("#scroller").evaluate(node => node.scrollTop), 200);
    await latest.tap();
    assert.ok(await gap(page) <= 2);
    assert.equal(await latest.isVisible(), false);
    assertNoErrors();
  });

  it("leaves a row opened at the end in view while the turn goes on", async t => {
    const {page, relay, assertNoErrors} = await phone(t);
    await page.tap('.row[data-id="sess-done"] .row-body');
    await page.locator("#events .entry.turn").waitFor();
    const output = Array.from({length: 60}, (_, i) => `line ${i}`).join("\n");
    relay.pushEvent("sess-done", [{type: "delta", text: paragraphs(40)}, {type: "message-end"},
      {type: "tool", id: "t", state: "started", name: "Bash", input: {command: "make"}},
      {type: "tool", id: "t", state: "completed", name: "Bash", output}]);
    await page.locator("#events .call-row").waitFor();
    assert.ok(await gap(page) <= 2);
    const top = await page.locator("#scroller").evaluate(node => node.scrollTop);
    await page.tap("#events .call-row");
    await page.locator("#latest").waitFor();
    relay.pushEvent("sess-done", [{type: "delta", text: "Next."}]);
    await page.locator("#latest .news").waitFor();
    await gap(page);
    assert.equal(await page.locator("#scroller").evaluate(node => node.scrollTop), top);
    assertNoErrors();
  });

  it("still follows after reconnecting behind another app, where no frame is drawn", async t => {
    const {page, relay, assertNoErrors} = await phone(t);
    await page.tap('.row[data-id="sess-done"] .row-body');
    await page.locator("#events .entry.turn").waitFor();
    await gap(page);
    await page.evaluate(() => {
      const draw = window.requestAnimationFrame, waiting = [];
      window.requestAnimationFrame = fn => waiting.push(fn);
      window.showPage = () => { window.requestAnimationFrame = draw; waiting.forEach(fn => draw(fn)); };
    });
    for (let i = 0; i < 40; i++) relay.pushEvent("sess-done", [{type: "status", text: `Step ${i}`}]);
    await page.getByText("Step 39").waitFor({state: "attached"});
    relay.closeSockets();
    relay.pushEvent("sess-done", [{type: "status", text: "Done while away"}]);
    await page.getByText("Done while away").waitFor({state: "attached"});
    await page.evaluate(() => window.showPage());
    assert.ok(await gap(page) <= 2);
    relay.pushEvent("sess-done", [{type: "delta", text: paragraphs(40)}]);
    await page.waitForFunction(() => document.querySelectorAll("#events p").length >= 40);
    assert.ok(await gap(page) <= 2);
    assertNoErrors();
  });

  it("keeps the reader's place across a reconnection and asks only for what is new", async t => {
    const relay = new FakeRelay();
    relay.sessions.get("sess-done").units[1].events[0].text = paragraphs(80);
    const {page, assertNoErrors} = await phone(t, relay);
    await page.tap('.row[data-id="sess-done"] .row-body');
    await page.locator("#events .entry.turn").waitFor();
    await page.locator("#scroller").evaluate(node => { node.scrollTop = 300; });
    await page.locator("#latest").waitFor();
    relay.pushEvent("sess-done", [{type: "status", text: "Heard before the drop"}]);
    await page.getByText("Heard before the drop").waitFor();
    const before = relay.calls("agents/session.open").length;
    relay.closeSockets();
    relay.pushEvent("sess-done", [{type: "input", text: "Sent while away"}]);
    await page.locator("#events .words", {hasText: "Sent while away"}).waitFor();
    assert.equal(relay.calls("agents/session.open").length, before + 1);
    assert.equal(relay.calls("agents/session.history").at(-1).params.after, 3, "all it held is kept");
    assert.equal(await page.locator("#scroller").evaluate(node => node.scrollTop), 300);
    assertNoErrors();
  });

  it("reads the history afresh from another service, and offers earlier turns again from the same one", async t => {
    const {page, relay, assertNoErrors} = await phone(t);
    await page.tap('.row[data-id="sess-claude"] .row-body');
    const earlier = page.locator("#earlier");
    await earlier.waitFor();
    const opened = () => relay.calls("agents/session.open").length;
    const reconnect = async () => {
      const before = opened();
      relay.closeSockets();
      await until(() => opened() > before);
      await gap(page);
    };
    await reconnect();
    await earlier.waitFor();
    relay.generation = "fake-gen-2";
    relay.sessions.get("sess-claude").units.at(-1).events[0].text = "Rewritten by the new service.";
    await reconnect();
    await page.locator("#events .entry.text", {hasText: "Rewritten by the new service."}).waitFor();
    assertNoErrors();
  });

  it("shows a failed reconnection to a reader anywhere in the conversation", async t => {
    const relay = new FakeRelay(), handle = relay.handleRpc.bind(relay);
    relay.sessions.get("sess-done").units[1].events[0].text = paragraphs(120);
    const {page} = await phone(t, relay);
    await page.tap('.row[data-id="sess-done"] .row-body');
    await page.locator("#events .entry.turn").waitFor();
    relay.handleRpc = (ws, msg) => msg.method === "agents/session.open"
      ? ws.send(JSON.stringify({jsonrpc: "2.0", id: msg.id, error: {code: -32603, message: "Store unreadable"}})) : handle(ws, msg);
    relay.closeSockets();
    const retry = page.locator("#thread-status").getByRole("button", {name: "Retry"});
    await retry.waitFor();
    const {y} = await retry.boundingBox();
    assert.ok(y > 0 && y < 400, `Retry at ${y}`);
    relay.handleRpc = handle;
    await retry.tap();
    await retry.waitFor({state: "detached"});
    assert.ok(await gap(page) <= 2);
  });

  it("reopens a conversation a little above its end where it was left", async t => {
    const relay = new FakeRelay();
    relay.sessions.get("sess-done").units[1].events[0].text = paragraphs(80);
    const {page, assertNoErrors} = await phone(t, relay);
    await page.tap('.row[data-id="sess-done"] .row-body');
    await page.locator("#events .entry.turn").waitFor();
    await gap(page);
    await page.locator("#scroller").evaluate(node => { node.scrollTop -= 60; });
    await page.locator("#latest").waitFor();
    await page.tap("#back");
    await page.tap('.row[data-id="sess-done"] .row-body');
    await page.locator("#latest").waitFor();
    assert.ok(Math.abs(await gap(page) - 60) <= 2);
    assertNoErrors();
  });

  it("settles only the confirmed sessions that are still finished", async t => {
    const seed = createSampleFixture();
    seed.sessions.push({row: {id: "other", title: "Other", cwd: "/tmp/demo/beta", key: "completed", last_time: 1}, units: []});
    const {page, relay, assertNoErrors} = await phone(t, new FakeRelay(seed));
    await page.tap("#settle-finished");
    await page.getByRole("button", {name: "Settle 2"}).last().waitFor();
    relay.pushRowChange("sess-done", {key: "approval"});
    await page.locator('.row[data-id="sess-done"] .dot[data-kind="you"]').waitFor();
    await page.locator("#row-sheet-actions .btn").tap();
    await page.locator("#notice").getByText("Settled 1.").waitFor();
    assert.deepEqual(relay.calls("agents/settle").map(call => call.params.id), ["other"]);
    await page.locator('.row[data-id="other"]').waitFor({state: "detached"});
    await page.locator("#notice").getByRole("button", {name: "Undo"}).tap();
    await page.locator('.row[data-id="other"]').waitFor();
    assertNoErrors();
  });

  it("returns to the board where it was left, and shows a long list a page at a time", async t => {
    const seed = createSampleFixture();
    for (let i = 0; i < 130; i++) {
      seed.sessions.push({row: {id: `old-${i}`, title: `Older ${i}`, cwd: "/tmp/demo/beta", key: "completed", last_time: 1e9 - i}, units: []});
    }
    const {page, assertNoErrors} = await phone(t, new FakeRelay(seed));
    const more = page.locator(".show-more");
    assert.equal(await more.textContent(), "Show more · 32 not shown");
    await page.locator('.row[data-id="old-60"]').scrollIntoViewIfNeeded();
    const top = await page.evaluate(() => scrollY);
    assert.ok(top > 1000);
    await page.tap('.row[data-id="old-60"] .row-body');
    await page.waitForSelector('body[data-view="thread"]');
    await page.tap("#back");
    await page.waitForFunction(top => Math.abs(scrollY - top) <= 2, top);
    await more.tap();
    await page.waitForFunction(() => document.querySelectorAll("#rows .row").length === 133);
    assert.equal(await more.count(), 0);
    await page.evaluate(() => scrollTo(0, document.body.scrollHeight));
    const end = await page.evaluate(() => scrollY);
    await page.locator("#settled").evaluate(button => button.click());
    await page.locator('.row[data-id="sess-settled"]').waitFor();
    await page.tap("#settled");
    await page.waitForFunction(end => Math.abs(scrollY - end) <= 2, end);
    assertNoErrors();
  });

  it("leaves a focused worker alone while other sessions change", async t => {
    const app = await harness.openApp({viewport: DESKTOP_VIEWPORT});
    t.after(app.close);
    const {page, relay} = app;
    await page.click('.row[data-id="sess-claude"] .row-body');
    const worker = page.locator(".worker.subagent");
    await worker.focus();
    relay.pushRowChange("sess-done", {title: "Renamed elsewhere"});
    await page.locator(".row-title", {hasText: "Renamed elsewhere"}).waitFor();
    assert.ok(await worker.evaluate(node => node === document.activeElement));
    app.assertNoErrors();
  });
});
