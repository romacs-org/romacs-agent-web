// Isolated Chromium smoke tests for romacs-agent-web against real web/ DOM
// and FakeRelay WebSocket fixtures. Run with:
//   node --test tests/browser/*.test.mjs

import assert from "node:assert/strict";
import {after, before, describe, it} from "node:test";
import {DESKTOP_VIEWPORT, MOBILE_VIEWPORT, createBrowserHarness} from "./harness.mjs";
import {FakeRelay} from "./fake-relay.mjs";

async function isVisible(page, selector) {
  return page.locator(selector).isVisible();
}

describe("romacs-agent-web browser smoke tests", () => {
  let harness;

  before(async () => {
    harness = await createBrowserHarness();
  });

  after(async () => {
    await harness?.close();
  });

  it("shows what it had before Romacs answers, on the inbox and in a session", async t => {
    const app = await harness.openApp({viewport: MOBILE_VIEWPORT, hasTouch: true});
    t.after(app.close);
    const {page, relay} = app;
    const isSaved = () => page.evaluate(async () => !!await (await import("/cache.js")).cached("board"));
    while (!await isSaved()) await page.waitForTimeout(50);
    const handle = relay.handleRpc.bind(relay);
    const held = [];
    relay.handleRpc = (ws, msg) => held.push([ws, msg]);
    await page.reload();
    await page.locator('.row[data-id="sess-claude"]').waitFor();
    assert.notEqual(await page.getAttribute("body", "data-connection"), "open");
    await page.tap('.row[data-id="sess-claude"] .row-body');
    assert.equal(await page.textContent("#title"), "Audit routing");
    await page.locator("#thread-status").getByText("Loading conversation…").waitFor();
    await page.reload();
    await page.waitForFunction(() => document.getElementById("title").textContent === "Audit routing");
    assert.equal(await page.getAttribute("body", "data-view"), "thread");
    relay.handleRpc = handle;
    for (const [ws, msg] of held.splice(0)) handle(ws, msg);
    await page.locator("#events .entry").first().waitFor();
    assert.equal(await page.textContent("#thread-status"), "");
    app.assertNoErrors();
  });

  it("follows a session once, however early it was opened", async t => {
    const app = await harness.openApp({viewport: MOBILE_VIEWPORT, hasTouch: true});
    t.after(app.close);
    const {page, relay} = app, handle = relay.handleRpc.bind(relay), held = [], asked = [];
    const isSaved = () => page.evaluate(async () => !!await (await import("/cache.js")).cached("board"));
    while (!await isSaved()) await page.waitForTimeout(50);
    // The socket is open, and Romacs has yet to say hello.
    const isOther = ({method, params}) => /session\.(open|close|history)$/.test(method) && params.id !== "sess-claude";
    relay.handleRpc = (ws, msg) => { if (!isOther(msg)) asked.push(msg.method); held.push([ws, msg]); };
    await page.goto("about:blank");
    held.length = asked.length = 0;   // what the page before had still to ask
    await page.goto("https://romacs.test/");
    await page.tap('.row[data-id="sess-claude"] .row-body');
    await page.locator("#thread-status").getByText("Loading conversation…").waitFor();
    assert.deepEqual(asked, ["agents/hello"]);
    relay.handleRpc = (ws, msg) => { if (!isOther(msg)) asked.push(msg.method); handle(ws, msg); };
    for (const [ws, msg] of held) handle(ws, msg);
    await page.locator("#events .entry").first().waitFor();
    assert.equal(asked.filter(method => method === "agents/session.open").length, 1);
    app.assertNoErrors();
  });

  it("follows a session once when the connection drops while the saved list is read", async t => {
    const app = await harness.openApp({viewport: MOBILE_VIEWPORT, hasTouch: true});
    t.after(app.close);
    const {page, relay} = app, handle = relay.handleRpc.bind(relay), asked = [];
    const isSaved = () => page.evaluate(async () => !!await (await import("/cache.js")).cached("board"));
    while (!await isSaved()) await page.waitForTimeout(50);
    // The whole list never comes from storage, so each welcome waits a second for it.
    await page.addInitScript(() => {
      const {get} = IDBObjectStore.prototype;
      IDBObjectStore.prototype.get = function (key) { return key === "board" ? {} : get.call(this, key); };
    });
    relay.handleRpc = (ws, msg) => {
      const isFirst = msg.method === "agents/hello" && !asked.includes(msg.method);
      if (isFirst) asked.length = 0;   // the page before this one had more to ask
      if (msg.method !== "agents/session.open" || msg.params.id === "sess-claude") asked.push(msg.method);
      handle(ws, msg);
      if (isFirst) setTimeout(() => ws.close(), 50);
    };
    await page.reload();
    await page.tap('.row[data-id="sess-claude"] .row-body');
    await page.locator("#events .entry").first().waitFor();
    assert.equal(asked.filter(method => method === "agents/hello").length, 2);
    assert.equal(asked.filter(method => method === "agents/session.open").length, 1);
    assert.equal(asked.filter(method => method === "agents/sessions.watch").length, 1);
    app.assertNoErrors();
  });

  it("offers to try again when the rest of the list does not come", async t => {
    const relay = new FakeRelay(), handle = relay.handleRpc.bind(relay);
    let broken = true, why = "The page is stale";
    relay.handleRpc = (ws, msg) => {
      const send = data => ws.send(JSON.stringify({jsonrpc: "2.0", id: msg.id, ...data}));
      if (msg.method === "agents/page") return send({error: {code: -32000, message: why}});
      if (msg.method !== "agents/sessions.watch" || !broken) return handle(ws, msg);
      const [first] = relay.sessions.values();
      send({result: {revision: relay.listRevision, reset: true, rows: [first.row], removed: [], more: "next"}});
    };
    const app = await harness.openApp({viewport: MOBILE_VIEWPORT, hasTouch: true, relay});
    t.after(app.close);
    const {page} = app, status = page.locator("#list-status");
    await status.getByText("The page is stale").waitFor();
    assert.equal(await page.locator("#rows .row").count(), 1);
    why = "Store unreadable";
    await status.getByRole("button", {name: "Retry"}).tap();
    await status.getByText("Store unreadable").waitFor();
    broken = false;
    await status.getByRole("button", {name: "Retry"}).tap();
    await page.locator('.row[data-id="sess-done"]').waitFor();
    assert.equal(await status.textContent(), "");
    app.assertNoErrors();
  });

  it("settles the open session, leaves it, and can undo that", async t => {
    const app = await harness.openApp({viewport: MOBILE_VIEWPORT, hasTouch: true});
    t.after(app.close);
    const {page, relay} = app, settle = page.locator("#settle");
    const inInbox = page.locator('.row[data-id="sess-done"]');
    await inInbox.locator(".row-body").tap();
    await page.locator("#events .entry").first().waitFor();
    assert.equal(await settle.getAttribute("aria-label"), "Settle and close");
    // Left and opened again before the answer, it stays open.
    const handle = relay.handleRpc.bind(relay);
    let answer;
    relay.handleRpc = (ws, msg) => { if (msg.method === "agents/settle") answer = () => apply(ws, msg); else handle(ws, msg); };
    const apply = (ws, {id}) => ws.send(JSON.stringify({jsonrpc: "2.0", id, result: {state: "applied"}}));
    await settle.tap();
    await page.tap("#back");
    await inInbox.locator(".row-body").tap();
    await page.locator("#events .entry").first().waitFor();
    answer();
    await page.locator("#notice").getByText("Settled.").waitFor();
    assert.equal(await page.getAttribute("body", "data-view"), "thread");
    relay.handleRpc = handle;
    await settle.tap();
    await page.waitForSelector('body[data-view="list"]');
    await inInbox.waitFor({state: "detached"});
    assert.deepEqual(relay.calls("agents/settle").map(({params}) => [params.id, params.on]), [["sess-done", true]]);
    await page.locator("#notice").getByRole("button", {name: "Undo"}).tap();
    await inInbox.waitFor();
    assert.equal(await page.textContent("#notice"), "");
    // Open and settled, it is brought back in place.
    relay.pushRowChange("sess-done", {key: "settled"});
    await page.tap("#settled");
    await inInbox.locator(".row-body").tap();
    await page.waitForFunction(() => document.getElementById("settle").title === "Bring back");
    await settle.tap();
    await page.waitForFunction(() => document.getElementById("settle").title === "Settle and close");
    assert.equal(await page.getAttribute("body", "data-view"), "thread");
    app.assertNoErrors();
  });

  it("offers no tick beside a request, nor for a thread of another session", async t => {
    const app = await harness.openApp();
    t.after(app.close);
    const {page, relay} = app;
    await page.click('.row[data-id="sess-done"] .row-body');
    await page.locator("#settle").waitFor();
    await page.keyboard.press("Alt+x");
    await page.fill("#command-query", "settle and close");
    relay.pushRowChange("sess-done", {key: "approval"});
    await page.locator("#settle").waitFor({state: "hidden"});
    await page.keyboard.press("Enter");
    assert.equal(relay.calls("agents/settle").length, 0, "it asks for something since M-x opened");
    relay.pushRowChange("sess-done", {key: "completed"});
    await page.locator("#settle").waitFor();
    relay.pushRowChange("sess-done", {parent: "sess-claude"});
    await page.locator("#settle").waitFor({state: "hidden"});
    app.assertNoErrors();
  });

  it("shows session details on a narrow board without opening the thread on release", async t => {
    const app = await harness.openApp({viewport: {width: 320, height: 568}, hasTouch: true});
    t.after(app.close);
    const {page} = app;
    const touch = await page.context().newCDPSession(page);
    const {x, y} = await page.locator('.row[data-id="sess-claude"] .row-body').boundingBox();
    await touch.send("Input.dispatchTouchEvent", {type: "touchStart", touchPoints: [{x: x + 20, y: y + 15}]});
    await page.locator("#row-sheet-note").waitFor();
    await touch.send("Input.dispatchTouchEvent", {type: "touchEnd", touchPoints: []});
    assert.equal(await page.textContent("#row-sheet-title"), "Audit routing");
    assert.match(await page.textContent("#row-sheet-note"), /alpha · 1 thread needs you · Working: Inspecting tests/);
    await page.tap("#row-sheet-cancel");
    assert.equal(await page.getAttribute("body", "data-view"), "list");
    await page.tap('.row[data-id="sess-claude"] .row-body');
    await page.waitForSelector('body[data-view="thread"]');
    app.assertNoErrors();
  });

  it("preserves unaffected board controls while updating order and project labels", async t => {
    const app = await harness.openApp();
    t.after(app.close);
    const {page, relay} = app;
    const fold = page.locator('.row[data-id="sess-claude"] .count');
    await fold.focus();
    const before = await fold.elementHandle();
    relay.pushRowChange("sess-done", {key: "approval", title: "Check changes", last_time: Date.now() / 1000});
    await page.locator(".row-title", {hasText: "Check changes"}).waitFor();
    assert.ok(await before.evaluate(node => node === document.activeElement));
    assert.deepEqual(await page.locator("#rows .row-title").allTextContents(), ["Check changes", "Audit routing", "Verify fixtures"], "a worker that asks shows while folded");

    // Changing another row's path can change this row's label, too.
    relay.pushRowChange("sess-done", {cwd: "/work/alpha"});
    await page.locator('.row[data-id="sess-claude"] .row-project', {hasText: "demo/alpha"}).waitFor();
    assert.ok(await fold.evaluate(node => node === document.activeElement));
    await page.keyboard.press("Enter");
    await page.locator('.row[data-id="sess-child"]').waitFor();
    app.assertNoErrors();
  });

  it("keeps stable Markdown blocks while matching a full parse at every split", async t => {
    const app = await harness.openApp();
    t.after(app.close);
    const result = await app.page.evaluate(async () => {
      const {renderMarkdown, updateMarkdown} = await import("/markdown.js");
      const source = [
        "# Title", "", "Intro", "A | B", "--- | ---", "1 | 2", "",
        "- task", "  - subtask", "", "  continued", "", "- more", "",
        "> quote", "> body", "", "```js", "a", "", "# literal", "```",
        "", "![image](/tmp/test.png)", "", "**done**",
      ].join("\r\n");
      const body = document.createElement("div");
      const oracle = document.createElement("div");
      let cursor, first;
      for (let i = 1; i <= source.length; i++) {
        const text = source.slice(0, i);
        cursor = updateMarkdown(body, text, cursor);
        oracle.replaceChildren(renderMarkdown(text, {streaming: true}));
        if (body.innerHTML !== oracle.innerHTML) return "Mismatch at " + i;
        if (cursor.kept) first ??= body.firstChild;
        if (first && body.firstChild !== first) return "Rebuilt heading at " + i;
      }
      return first?.textContent;
    });
    assert.equal(result, "Title");
    app.assertNoErrors();
  });

  it("keeps activity keyboard focus across text packets and shows the next worker update", async t => {
    const app = await harness.openApp();
    t.after(app.close);
    const {page, relay} = app;
    await page.click('.row[data-id="sess-claude"] .row-body');
    await page.locator(".worker.workflow").waitFor();
    const head = page.locator(".native .activity-head").first();
    await head.focus();
    for (const text of ["Streaming ", "without ", "churn"]) {
      relay.pushEvent("sess-claude", [{type: "delta", text}]);
    }
    await page.locator("#events .entry.text", {hasText: "Streaming without churn"}).waitFor();
    assert.ok(await head.evaluate(node => node === document.activeElement));
    relay.pushEvent("sess-claude", [
      {type: "task", id: "agent-1", state: "progress", subagent: true, activity: "Inspecting fixtures"},
    ]);
    await page.locator(".worker.subagent", {hasText: "Inspecting fixtures"}).waitFor();
    app.assertNoErrors();
  });

  it("desktop inbox lists active rows, folds children, searches, and settles sessions", async () => {
    const app = await harness.openApp({viewport: DESKTOP_VIEWPORT});
    const {page, relay} = app;
    try {
      assert.equal(await page.evaluate(() => document.body.dataset.view), "list");
      assert.equal(await isVisible(page, "#list"), true);
      assert.equal(await isVisible(page, ".empty-main"), true);

      const titles = await page.locator("#rows .row-title").allTextContents();
      assert.deepEqual(titles, ["Audit routing", "Verify fixtures", "Release checklist"]);
      assert.equal(await page.locator("#settled").textContent(), "Settled 1");
      assert.match((await page.locator("#rows .section").allTextContents()).join(" "), /^Needs you1 DoneSettle 1$/);
      assert.match(await page.locator('.row[data-id="sess-claude"] .row-state').textContent(), /^1 thread needs you/);

      // A worker shows folded only while it asks; the toggle unfolds and refolds the others.
      relay.pushRowChange("sess-child", {key: "working"});
      await page.locator('.row[data-id="sess-child"]').waitFor({state: "detached"});
      const fold = page.locator('.row[data-id="sess-claude"] .count');
      assert.equal(await fold.getAttribute("aria-expanded"), "false");
      await fold.click();
      await page.locator('.row[data-id="sess-child"]').waitFor({state: "visible"});
      assert.equal(await fold.getAttribute("aria-expanded"), "true");
      await fold.click();
      await page.locator('.row[data-id="sess-child"]').waitFor({state: "detached"});

      // Search filters roots and shows empty state on non-match.
      await page.fill("#query", "Release");
      await page.waitForFunction(() => document.querySelectorAll("#rows .row").length === 1);
      assert.deepEqual(await page.locator("#rows .row-title").allTextContents(), ["Release checklist"]);

      await page.fill("#query", "does-not-exist");
      await page.locator("#rows .empty").waitFor({state: "visible"});
      assert.equal(await page.locator("#rows .empty").textContent(), "No matching sessions.");

      await page.fill("#query", "");
      await page.waitForFunction(() => document.querySelectorAll("#rows .row").length === 2);

      // Settle finished session via row button and inspect Settled section.
      await page.locator('.row[data-id="sess-done"] .settle-btn').click();
      await page.waitForFunction(() => !document.querySelector('.row[data-id="sess-done"]'));
      assert.equal(relay.calls("agents/settle").length, 1);
      assert.deepEqual(
        {id: relay.calls("agents/settle")[0].params.id, on: relay.calls("agents/settle")[0].params.on},
        {id: "sess-done", on: true},
      );
      assert.equal(await page.locator("#settled").textContent(), "Settled 2");

      await page.click("#settled");
      await page.waitForFunction(() => document.getElementById("list-label").textContent === "Settled");
      const settledTitles = await page.locator("#rows .row-title").allTextContents();
      assert.ok(settledTitles.includes("Release checklist"));
      assert.ok(settledTitles.includes("Archived cleanup"));

      await page.click("#settled");
      await page.waitForFunction(() => document.getElementById("list-label").textContent === "Inbox");
      assert.deepEqual(await page.locator("#rows .row-title").allTextContents(), ["Audit routing"]);

      app.assertNoErrors();
    } finally {
      await app.close();
    }
  });

  it("opens a session, renders history, loads earlier turns, and reopens without duplicating", async () => {
    const app = await harness.openApp({viewport: DESKTOP_VIEWPORT});
    const {page, relay} = app;
    try {
      await page.locator('.row[data-id="sess-claude"]').click();
      await page.waitForSelector('body[data-view="thread"]');
      await page.locator("#events .entry.prompt").first().waitFor({state: "visible"});

      assert.equal(await isVisible(page, "#list"), true, "Desktop keeps sidebar visible");
      assert.equal(await isVisible(page, "#back"), false, "Desktop hides mobile back button");
      assert.equal(await page.locator("#title").textContent(), "Audit routing");
      assert.match(await page.locator("#model").textContent(), /claude.*Sonnet 4/);

      // Initial history loads the most recent 3 turns and exposes Earlier turns.
      const initialPrompts = await page.locator("#events .entry.prompt .words").allTextContents();
      assert.deepEqual(initialPrompts, ["Turn two check", "Turn three check", "Check routing behavior"]);
      assert.equal(await isVisible(page, "#earlier"), true);

      // Loading earlier turns prepends Turn 1 and hides the button when exhausted.
      await page.click("#earlier");
      await page.waitForFunction(() => document.getElementById("earlier").hidden);
      const allPrompts = await page.locator("#events .entry.prompt .words").allTextContents();
      assert.deepEqual(allPrompts, [
        "Earlier turn one",
        "Turn two check",
        "Turn three check",
        "Check routing behavior",
      ]);
      const earlierCall = relay.calls("agents/session.history").find(c => c.params.upto === 2);
      assert.ok(earlierCall, "Expected agents/session.history call for earlier page");

      // Switching away and back reuses cached history without duplicating entries.
      await page.locator('.row[data-id="sess-done"]').click();
      await page.waitForFunction(() => document.getElementById("title").textContent === "Release checklist");
      await page.locator('.row[data-id="sess-claude"]').click();
      await page.waitForFunction(() => document.getElementById("title").textContent === "Audit routing");
      assert.deepEqual(await page.locator("#events .entry.prompt .words").allTextContents(), allPrompts);

      app.assertNoErrors();
    } finally {
      await app.close();
    }
  });

  it("persists per-conversation and new-session drafts across reload, sends messages, and starts a new session", async () => {
    const app = await harness.openApp({viewport: DESKTOP_VIEWPORT});
    const {page, relay} = app;
    try {
      // Per-conversation draft survives reload and clears on send.
      await page.locator('.row[data-id="sess-done"]').click();
      await page.waitForSelector('body[data-view="thread"]');
      await page.fill("#message", "Ship the smoke harness");
      assert.equal(
        await page.evaluate(() => localStorage.getItem("romacs-draft:id:sess-done")),
        "Ship the smoke harness",
      );

      await page.reload({waitUntil: "domcontentloaded"});
      await page.waitForSelector('body[data-connection="open"]');
      await page.locator("#message").waitFor({state: "visible"});
      assert.equal(await page.inputValue("#message"), "Ship the smoke harness");

      await page.click("#send");
      await page.waitForFunction(() => document.getElementById("message").value === "");
      await page.locator("#events .entry.text", {hasText: "Ack: Ship the smoke harness"}).waitFor({state: "visible"});
      assert.equal(await page.evaluate(() => localStorage.getItem("romacs-draft:id:sess-done")), null);
      const sendCalls = relay.calls("agents/send");
      assert.equal(sendCalls.length, 1);
      assert.equal(sendCalls[0].params.id, "sess-done");
      assert.equal(sendCalls[0].params.text, "Ship the smoke harness");
      assert.equal(sendCalls[0].params.mode, "now");

      // New-session draft saves text, project, and model choice across reload and starts a session.
      await page.click("#new");
      await page.waitForSelector('body[data-view="draft"]');
      await page.waitForFunction(() => document.getElementById("draft-project").textContent === "alpha");

      await page.click("#draft-project");
      await page.locator("#project-list .project-item", {hasText: "beta"}).click();
      assert.equal(await page.locator("#draft-project").textContent(), "beta");

      await page.click("#draft-model");
      await page.selectOption("#draft-provider", "codex");
      await page.selectOption("#draft-model-id", "gpt-5");
      await page.selectOption("#draft-effort", "high");
      await page.locator("#draft-models-form button.primary").click();
      assert.match(await page.locator("#draft-model").textContent(), /codex.*GPT-5.*high/);

      await page.fill("#draft-message", "Draft a fresh synthetic task");

      await page.reload({waitUntil: "domcontentloaded"});
      await page.waitForSelector('body[data-connection="open"]');
      await page.waitForSelector('body[data-view="draft"]');
      assert.equal(await page.locator("#draft-project").textContent(), "beta");
      await page.locator("#draft-model", {hasText: /codex.*GPT-5.*high/}).waitFor();
      assert.equal(await page.inputValue("#draft-message"), "Draft a fresh synthetic task");

      await page.click("#draft-send");
      await page.waitForSelector('body[data-view="thread"]');
      await page.locator("#events .entry.text", {hasText: "Started: Draft a fresh synthetic task"}).waitFor({state: "visible"});
      assert.equal(await page.evaluate(() => localStorage.getItem("romacs-draft:new")), null);

      const startCalls = relay.calls("agents/start");
      assert.equal(startCalls.length, 1);
      assert.deepEqual(
        {
          cwd: startCalls[0].params.cwd,
          prompt: startCalls[0].params.prompt,
          provider: startCalls[0].params.provider,
          model: startCalls[0].params.model,
          effort: startCalls[0].params.effort,
        },
        {
          cwd: "/tmp/demo/beta",
          prompt: "Draft a fresh synthetic task",
          provider: "codex",
          model: "gpt-5",
          effort: "high",
        },
      );

      app.assertNoErrors();
    } finally {
      await app.close();
    }
  });

  it("renders delegated threads, live subagents, and workflows in activity and handles navigation and live updates", async () => {
    const app = await harness.openApp({viewport: DESKTOP_VIEWPORT});
    const {page, relay} = app;
    try {
      await page.locator('.row[data-id="sess-claude"]').click();
      await page.waitForSelector('body[data-view="thread"]');

      await page.locator("#activity .worker.thread", {hasText: "Verify fixtures"}).waitFor({state: "visible"});
      await page.locator("#activity .worker.subagent", {hasText: "Verify routes"}).waitFor({state: "visible"});
      await page.locator("#activity .worker.workflow", {hasText: "Lint pass"}).waitFor({state: "visible"});
      assert.match(await page.locator("#meta").textContent(), /1 subagent pending/);
      assert.match(
        await page.locator("#activity .workflows .activity-head").textContent(),
        /Workflow · 1 pending · 2\/3 finished/,
      );

      // Live subagent progress updates activity panel in place.
      relay.pushEvent("sess-claude", [
        {type: "task", id: "agent-1", state: "progress", subagent: true, activity: "Running checks"},
      ]);
      await page.locator("#activity .worker.subagent .doing", {hasText: "Running checks"}).waitFor({state: "visible"});

      // Folding/unfolding an activity section hides and restores its workers.
      const subagentHead = page.locator("#activity .native .activity-head", {hasText: "Subagents (1)"});
      assert.equal(await subagentHead.getAttribute("aria-expanded"), "true");
      await subagentHead.click();
      assert.equal(await subagentHead.getAttribute("aria-expanded"), "false");
      assert.equal(await isVisible(page, "#activity .worker.subagent"), false);
      await subagentHead.click();
      assert.equal(await subagentHead.getAttribute("aria-expanded"), "true");
      assert.equal(await isVisible(page, "#activity .worker.subagent"), true);

      // Clicking a delegated thread opens it; parent link returns to the parent session.
      await page.locator("#activity .worker.thread", {hasText: "Verify fixtures"}).click();
      await page.waitForFunction(() => document.getElementById("title").textContent === "Verify fixtures");
      await page.locator("#events .entry.text", {hasText: "Fixture isolation confirmed."}).waitFor({state: "visible"});

      await page.locator("#meta .parent").click();
      await page.waitForFunction(() => document.getElementById("title").textContent === "Audit routing");
      await page.locator("#activity .worker.subagent", {hasText: "Verify routes"}).waitFor({state: "visible"});

      // Completing the subagent removes it from the activity panel.
      const completed = relay.pushEvent("sess-claude", [
        {type: "tool", id: "agent-1", state: "completed", output: "All routes valid"},
      ]);
      relay.pushRowChange("sess-claude", {workers: {seq: completed.seq, running: []}});
      await page.locator("#activity .worker.subagent").waitFor({state: "detached"});

      app.assertNoErrors();
    } finally {
      await app.close();
    }
  });

  it("mobile layout switches between single-pane board, thread, send, and new-session draft views", async () => {
    const app = await harness.openApp({viewport: MOBILE_VIEWPORT});
    const {page} = app;
    try {
      assert.equal(await page.evaluate(() => document.body.dataset.view), "list");
      assert.equal(await isVisible(page, "#list"), true);
      assert.equal(await isVisible(page, "#thread"), false);

      // Opening a thread hides the sidebar and shows the back button and composer.
      await page.locator('.row[data-id="sess-done"]').click();
      await page.waitForSelector('body[data-view="thread"]');
      assert.equal(await isVisible(page, "#list"), false);
      assert.equal(await isVisible(page, "#thread"), true);
      assert.equal(await isVisible(page, "#back"), true);
      assert.equal(await isVisible(page, "#message"), true);

      // Send works end-to-end on mobile viewport.
      await page.fill("#message", "Mobile ping");
      await page.click("#send");
      await page.locator("#events .entry.text", {hasText: "Ack: Mobile ping"}).waitFor({state: "visible"});

      // Back arrow returns to the board pane.
      await page.click("#back");
      await page.waitForSelector('body[data-view="list"]');
      assert.equal(await isVisible(page, "#list"), true);
      assert.equal(await isVisible(page, "#thread"), false);

      // New session opens single-pane draft view and returns via draft-back.
      await page.click("#new");
      await page.waitForSelector('body[data-view="draft"]');
      assert.equal(await isVisible(page, "#list"), false);
      assert.equal(await isVisible(page, "#draft"), true);
      assert.equal(await isVisible(page, "#draft-back"), true);

      await page.click("#draft-back");
      await page.waitForSelector('body[data-view="list"]');
      assert.equal(await isVisible(page, "#list"), true);

      app.assertNoErrors();
    } finally {
      await app.close();
    }
  });

  it("follows the latest reply through approvals without moving a reader in history", async t => {
    const relay = new FakeRelay(), id = "sess-done";
    relay.sessions.get(id).units[1].events[0].text = "One line of a long reply.\n".repeat(60);
    const app = await harness.openApp({viewport: {width: 320, height: 568}, relay});
    t.after(app.close);
    const {page} = app;
    await page.locator(`.row[data-id="${id}"] .row-title`).click();
    await page.waitForSelector("#events .markdown");
    const log = page.locator("#scroller");
    const position = () => log.evaluate(async el => {
      // Let the browser deliver resize observations before measuring.
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return {top: el.scrollTop, gap: el.scrollHeight - el.clientHeight - el.scrollTop};
    });
    const ask = key => relay.pushPending(id, {
      handle: {id: key}, kind: "approval",
      tool: {name: "Bash", input: {command: "npm test"}, reason: "Run the checks."},
    });
    assert.ok((await position()).gap <= 2);
    ask("first");
    await page.waitForSelector("#pending .allow");
    assert.ok((await position()).gap <= 2);
    await page.click("#pending .allow");
    await page.waitForSelector("#pending .allow", {state: "hidden"});
    await log.evaluate(el => { el.scrollTop = 100; });
    ask("second");
    await page.waitForSelector("#pending .allow");
    assert.equal((await position()).top, 100);
    app.assertNoErrors();
  });

  it("gives approvals space and lets the user reopen activity", async t => {
    const app = await harness.openApp({viewport: MOBILE_VIEWPORT});
    t.after(app.close);
    const {page, relay} = app;
    await page.click('.row[data-id="sess-claude"] .row-title');
    const worker = page.locator("#activity .worker.workflow");
    await worker.waitFor();
    relay.pushPending("sess-claude", {
      handle: {id: "check"}, kind: "approval",
      tool: {name: "Bash", input: {command: "npm run test:audio"}, reason: "Run the playback checks in Chromium."},
    });
    const toggle = page.locator(".activity-toggle");
    await toggle.waitFor();
    assert.match(await toggle.textContent(), /1 thread · 1 agent · 1 workflow/);
    assert.equal(await worker.isVisible(), false);
    await toggle.click();
    assert.ok(await worker.isVisible());
    await page.setViewportSize({width: 320, height: 568});
    assert.ok(await page.locator("#pending .allow").evaluate(button => {
      const box = button.getBoundingClientRect();
      return button.contains(document.elementFromPoint(box.x + 5, box.bottom - 5));
    }));
    await toggle.click();
    await page.setViewportSize(MOBILE_VIEWPORT);
    await page.click("#pending .allow");
    await worker.waitFor();
    assert.equal(await toggle.isVisible(), false);
    app.assertNoErrors();
  });

  it("keeps approvals reachable above a multiline draft with a landscape keyboard", async t => {
    const app = await harness.openApp({viewport: {width: 568, height: 240}});
    t.after(app.close);
    const {page, relay} = app;
    await page.click('.row[data-id="sess-claude"] .row-body');
    await page.fill("#message", "More detail\n".repeat(12));
    relay.pushPending("sess-claude", {handle: {id: "check"}, kind: "approval"});
    await page.locator("#pending .allow").waitFor({state: "attached"});
    assert.ok(await page.locator(".composer-stack").evaluate(stack => stack.clientHeight >= 44));
    await page.click("#pending .allow", {timeout: 2000});
    await page.waitForSelector("#pending .allow", {state: "hidden"});
    app.assertNoErrors();
  });

  it("preserves answers during unrelated approvals and resets a reissued handle", async t => {
    const app = await harness.openApp();
    t.after(app.close);
    const {page, relay} = app;
    const id = "sess-claude";
    await page.click('[data-id="sess-claude"] .row-body');
    await page.waitForSelector(".worker.workflow");
    const question = {
      handle: {id: "q", token: "first"}, kind: "question",
      questions: [{id: "reason", text: "Why?", free_text: true}],
    };
    relay.pushPending(id, question);
    const input = page.locator("#pending .q-free");
    await input.fill("Keep me");
    relay.pushPending(id, {handle: {id: "approval"}, kind: "approval"});
    await page.locator("#pending .ask").nth(1).waitFor();
    assert.ok(await input.evaluate(node => node === document.activeElement));
    await page.locator("#pending .allow").nth(1).click();
    await page.locator("#pending .ask").nth(1).waitFor({state: "detached"});
    assert.equal(await input.inputValue(), "Keep me");
    relay.pushPending(id, {...question, handle: {id: "q", token: "second"}});
    await page.waitForFunction(() => document.querySelector(".q-free")?.value === "");
    await input.fill("New answer");
    await page.click("#pending .allow");
    await input.waitFor({state: "detached"});
    const {params} = relay.calls("agents/answer").at(-1);
    assert.equal(params.handle.token, "second");
    assert.equal(params.answers.reason.text, "New answer");
    app.assertNoErrors();
  });

  it("answers a question as Romacs asks it, which comes with no choices", async t => {
    const app = await harness.openApp({viewport: MOBILE_VIEWPORT});
    t.after(app.close);
    const {page, relay} = app;
    await page.click('[data-id="sess-claude"] .row-body');
    const option = (id, label, description = null) => ({id, label, description});
    const ask = (id, questions) => relay.pushPending("sess-claude", {handle: {id, run: 1}, kind: "question", choices: [], questions});
    const answers = () => relay.calls("agents/answer").at(-1).params;
    const name = {id: "q1", text: "Which name?", header: "Name", select: "one", free_text: true, options: [option("o1", "Meridian", "Short"), option("o2", "Halcyon")]};

    // One question of one choice: a tap answers it.
    ask("one", [name]);
    await page.getByText("Short", {exact: true}).waitFor();
    assert.equal(await isVisible(page, "#message"), false, "one place to write");
    await page.click("#write");
    assert.equal(await page.evaluate(() => document.activeElement.id), "message");
    await page.click("#model");
    await page.click("#switch-cancel");
    assert.equal(await isVisible(page, "#message"), true, "it stays while you use its buttons");
    await page.focus("#pending .q-free");
    assert.equal(await isVisible(page, "#message"), false);
    assert.equal(await page.locator("#pending .allow").isVisible(), false);
    await page.click("#pending .option");
    await page.locator("#pending .ask").waitFor({state: "detached"});
    assert.equal(answers().decision, "allow");
    assert.deepEqual(answers().answers, {q1: {options: ["o1"], text: null}});

    // Your own words, sent by Enter.
    ask("own", [name]);
    await page.fill("#pending .q-free", "Zenith");
    await page.press("#pending .q-free", "Enter");
    await page.locator("#pending .ask").waitFor({state: "detached"});
    assert.deepEqual(answers().answers, {q1: {options: [], text: "Zenith"}});

    // Several: sent once each has an answer.
    assert.equal(await isVisible(page, "#message"), true);
    await page.fill("#message", "A draft");
    ask("many", [name, {id: "q2", text: "Which hosts?", select: "many", free_text: false, options: [option("o1", "Forge"), option("o2", "Latchkey")]}]);
    await page.fill("#pending .q-free", "Zenith");
    await page.press("#pending .q-free", "Enter");
    assert.equal(await page.inputValue("#message"), "A draft");
    assert.equal(relay.calls("agents/send").length, 0);
    await page.click("#pending .option:has-text('Halcyon')");
    assert.equal(await page.inputValue("#pending .q-free"), "");
    assert.equal(await page.locator("#pending .allow").isDisabled(), true);
    assert.equal(await page.textContent("#pending .allow"), "Send · 1 left");
    await page.click("#pending .option:has-text('Forge')");
    await page.click("#pending .option:has-text('Latchkey')");
    await page.click("#pending .allow");
    await page.locator("#pending .ask").waitFor({state: "detached"});
    assert.deepEqual(answers().answers, {q1: {options: ["o2"], text: null}, q2: {options: ["o1", "o2"], text: null}});
    app.assertNoErrors();
  });

  it("opens a delegated thread above a tall pending question", async t => {
    const app = await harness.openApp({viewport: {width: 320, height: 568}});
    t.after(app.close);
    const {page, relay} = app;
    await page.click('.row[data-id="sess-claude"] .row-body');
    await page.locator(".worker.thread").waitFor({state: "attached"});
    relay.pushPending("sess-claude", {
      handle: {id: "question"}, kind: "question",
      questions: ["Audio format", "Video format", "Project location"].map(text => ({id: text, text, free_text: true})),
    });
    await page.locator(".q-free").first().waitFor();
    await page.click(".activity-toggle");
    await page.click(".worker.thread", {timeout: 2000});
    await page.waitForFunction(() => document.getElementById("title").textContent === "Verify fixtures");
    app.assertNoErrors();
  });

  it("M-x switches sessions from touch and keyboard without reopening", async t => {
    const app = await harness.openApp({viewport: MOBILE_VIEWPORT});
    t.after(app.close);
    const {page} = app;
    await page.click("#list .mx");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    const filled = await page.locator("#commands li").evaluateAll(items =>
      items.filter(item => getComputedStyle(item).backgroundColor !== "rgba(0, 0, 0, 0)")
        .map(item => item.getAttribute("aria-selected")));
    assert.deepEqual(filled, ["true"]);
    await page.fill("#command-query", "release beta");
    await page.keyboard.press("Enter");
    await page.waitForSelector('body[data-view="thread"]');
    assert.equal(await isVisible(page, "#commands"), false);
    await page.keyboard.press("Alt+x");
    await page.fill("#command-query", "release beta");
    assert.equal(await page.locator("#commands li").count(), 0, "it is already open");
    await page.fill("#command-query", "focus composer");
    await page.keyboard.press("Enter");
    assert.equal(await page.evaluate(() => document.activeElement.id), "message");
    app.assertNoErrors();
  });

  it("plays a first-message recording and keeps the transcript reachable with a full tray", async t => {
    const app = await harness.openApp({viewport: {width: 320, height: 568}});
    t.after(app.close);
    const {page, relay} = app;
    // One second of mono 8-bit PCM silence at 8 kHz.
    const wav = Buffer.alloc(8044, 128);
    Buffer.from("52494646641f000057415645666d74201000000001000100401f0000401f00000100080064617461401f0000", "hex").copy(wav);
    const file = {name: "take.wav", mimeType: "audio/wav", buffer: wav};
    let count = 0;
    await page.route("**/upload", route => route.fulfill({json: {path: `/qa/${++count}.wav`}}));
    await page.route("**/media?*", route => route.fulfill({body: wav, contentType: file.mimeType}));
    await page.click("#new");
    await page.setInputFiles("#draft-attach-file", file);
    await page.click("#draft-send");
    const audio = page.locator("#events .prompt audio");
    await audio.waitFor();
    assert.equal(await audio.getAttribute("preload"), "none");
    assert.ok(await audio.evaluate(player => {
      const band = player.closest(".entry.prompt");
      return band.scrollHeight <= band.clientHeight;
    }));
    assert.match(relay.calls("agents/start")[0].params.prompt, /\/qa\/1.wav/);
    await audio.evaluate(async player => { player.muted = true; await player.play(); player.pause(); });
    await page.setInputFiles("#attach-file", Array(6).fill(file));
    await page.waitForSelector("#attachments .attach-chip:nth-child(6):not(.uploading)");
    assert.ok((await page.locator("#scroller").boundingBox()).height > 80);
    const handle = relay.handleRpc.bind(relay);
    const received = Promise.withResolvers();
    relay.handleRpc = (ws, msg) => {
      if (msg.method !== "agents/send") return handle(ws, msg);
      received.resolve(() => handle(ws, msg));
    };
    await page.click("#send");
    const acknowledge = await received.promise;
    await page.setInputFiles("#attach-file", file);
    await page.waitForSelector("#attachments .attach-chip:nth-child(7):not(.uploading)");
    assert.ok(await page.isDisabled("#send"));
    const newest = await page.locator("#attachments audio").last().getAttribute("src");
    assert.match(newest, /^blob:/);
    acknowledge();
    await page.waitForSelector("#attachments .attach-chip:only-child");
    assert.match(relay.calls("agents/send")[0].params.text, /\/qa\/7.wav/);
    assert.equal(await page.locator("#attachments audio").getAttribute("src"), newest);
    app.assertNoErrors();
  });

  it("closes model dialogs on Escape and browser Back on small screens", async t => {
    const app = await harness.openApp({viewport: {width: 320, height: 568}});
    t.after(app.close);
    const {page} = app;
    await page.locator('.row[data-id="sess-done"] .row-body').press("Enter");
    await page.click("#model");
    await page.keyboard.press("Escape");
    await page.waitForSelector("#switch", {state: "hidden"});
    await page.click("#model");
    await page.goBack();
    await page.waitForSelector('body[data-view="list"]');
    assert.equal(await page.locator("dialog[open]").count(), 0);
    app.assertNoErrors();
  });

  for (const reopen of [false, true]) {
    it(`keeps ${reopen ? "a reopened draft" : "new attachments"} when a delayed start completes`, async t => {
      const app = await harness.openApp();
      t.after(app.close);
      const {page, relay} = app;
      const handle = relay.handleRpc.bind(relay);
      const received = Promise.withResolvers();
      relay.handleRpc = (ws, msg) => {
        if (msg.method !== "agents/start") return handle(ws, msg);
        received.resolve(() => handle(ws, msg));
      };
      await page.click("#new");
      await page.fill("#draft-message", "start a session");
      await page.click("#draft-send");
      const acknowledge = await received.promise;
      if (reopen) {
        await page.goBack();
        await page.waitForSelector('body[data-view="list"]');
        await page.click("#new");
        await page.fill("#draft-message", "start a session");
      } else {
        await page.route("**/upload", route => route.fulfill({json: {path: "/qa/next.png"}}));
        await page.route("**/image?*", route => route.fulfill({path: "web/icon-192.png"}));
        await page.setInputFiles("#draft-attach-file", "web/icon-192.png");
        await page.waitForSelector("#draft-attachments .attach-chip:not(.uploading)");
      }
      acknowledge();
      await page.waitForSelector("#draft-send:enabled");
      assert.equal(await page.inputValue("#draft-message"), reopen ? "start a session" : "");
      assert.equal(await page.locator("#draft-attachments .attach-chip").count(), reopen ? 0 : 1);
      app.assertNoErrors();
    });
  }
});
