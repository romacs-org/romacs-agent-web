// Isolated Chromium smoke tests for romacs-agent-web against real web/ DOM
// and FakeRelay WebSocket fixtures. Run with:
//   node --test tests/browser/*.test.mjs

import assert from "node:assert/strict";
import {after, before, describe, it} from "node:test";
import {DESKTOP_VIEWPORT, MOBILE_VIEWPORT, createBrowserHarness} from "./harness.mjs";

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

  it("desktop board lists active rows, folds children, searches, and settles sessions", async () => {
    const app = await harness.openApp({viewport: DESKTOP_VIEWPORT});
    const {page, relay} = app;
    try {
      assert.equal(await page.evaluate(() => document.body.dataset.view), "list");
      assert.equal(await isVisible(page, "#list"), true);
      assert.equal(await isVisible(page, ".empty-main"), true);

      const titles = await page.locator("#rows .row-title").allTextContents();
      assert.deepEqual(titles, ["Audit routing", "Release checklist"]);
      assert.equal(await page.locator("#settled").textContent(), "Settled 1");
      assert.equal(await page.locator("#list-tallies .tally").count(), 1);

      // Child thread starts folded under Audit routing; toggle unfolds and refolds it.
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
      await page.waitForFunction(() => document.getElementById("list-label").textContent === "Sessions");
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

  it("M-x switches sessions from touch and keyboard without reopening", async t => {
    const app = await harness.openApp({viewport: MOBILE_VIEWPORT});
    t.after(app.close);
    const {page} = app;
    await page.click("#list .mx");
    await page.fill("#command-query", "release beta");
    await page.keyboard.press("Enter");
    await page.waitForSelector('body[data-view="thread"]');
    assert.equal(await isVisible(page, "#commands"), false);
    await page.keyboard.press("Alt+x");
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
    acknowledge();
    await page.waitForSelector("#attachments .attach-chip:only-child");
    assert.match(relay.calls("agents/send")[0].params.text, /\/qa\/7.wav/);
    assert.match(await page.locator("#attachments audio").getAttribute("src"), /8.wav$/);
    app.assertNoErrors();
  });

  it("closes model dialogs on Escape and browser Back on small screens", async t => {
    const app = await harness.openApp({viewport: {width: 320, height: 568}});
    t.after(app.close);
    const {page} = app;
    await page.locator('.row[data-id="sess-done"] .row-title').press("Enter");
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
