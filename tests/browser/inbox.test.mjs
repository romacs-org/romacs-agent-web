// How the inbox feels: one shape for every entry, fixed cells, and what is read.

import assert from "node:assert/strict";
import {after, before, describe, it} from "node:test";
import {MOBILE_VIEWPORT, createBrowserHarness} from "./harness.mjs";
import {FakeRelay} from "./fake-relay.mjs";
import {createGalleryFixture} from "./gallery.mjs";

describe("the inbox", () => {
  let harness;
  before(async () => { harness = await createBrowserHarness(); });
  after(async () => { await harness?.close(); });

  async function open(t, options = {}) {
    const app = await harness.openApp({relay: new FakeRelay(createGalleryFixture()), ...options});
    t.after(app.close);
    await app.page.evaluate(() => document.fonts.ready);
    return app;
  }
  const entry = (page, id) => page.locator(`.row[data-id="${id}"]`);

  for (const viewport of [MOBILE_VIEWPORT, {width: 320, height: 568}, {width: 1280, height: 800}]) {
    it(`gives every entry one shape at ${viewport.width} pixels`, async t => {
      const {page, assertNoErrors} = await open(t, {viewport});
      await entry(page, "waiting").locator(".count").click();
      await entry(page, "w1").waitFor();
      const shapes = await page.locator("#rows .row").evaluateAll(rows => rows.map(row => {
        const top = row.getBoundingClientRect().top;
        return JSON.stringify([row.offsetHeight, ...[".row-top", ".row-title", ".row-state"].map(line => {
          const box = row.querySelector(line).getBoundingClientRect();
          return [Math.round(box.top - top), Math.round(box.height)];
        }), row.scrollWidth <= row.clientWidth, row.querySelector(".row-state").textContent !== ""]);
      }));
      assert.ok(shapes.length > 17);
      assert.equal(new Set(shapes).size, 1, [...new Set(shapes)].join("\n"));
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "nothing is wider than the screen");
      assertNoErrors();
    });
  }

  it("names each session's model beside its project", async t => {
    const {page, relay, assertNoErrors} = await open(t);
    const model = id => entry(page, id).locator(".row-model").textContent();
    await entry(page, "talk").locator(".row-model", {hasText: "Sonnet 4"}).waitFor();
    assert.equal(await model("untitled"), "", "one whose model is not known says nothing of it");
    relay.pushRowChange("talk", {model: "a-new-one"});
    await entry(page, "talk").locator(".row-model", {hasText: "a-new-one"}).waitFor();
    assertNoErrors();
  });

  it("moves nothing in an entry when its tool changes", async t => {
    const {page, relay, assertNoErrors} = await open(t);
    const places = () => entry(page, "working").evaluate(row => [".row-title", ".row-time", ".row-state"]
      .map(part => { const {x, y, width} = row.querySelector(part).getBoundingClientRect(); return [x, y, width]; }));
    const before = await places();
    for (const activity of ["Edit", null, "Grep"]) {
      relay.pushRowChange("working", {activity, last_time: Date.now() / 1000});
      await entry(page, "working").locator(".row-why", {hasText: activity || "thinking"}).waitFor();
      assert.deepEqual(await places(), before);
    }
    assertNoErrors();
  });

  it("steps from entry to entry over the headings", async t => {
    const {page, assertNoErrors} = await open(t);
    await entry(page, "failed").locator(".row-body").focus();
    const seen = [];
    for (let i = 0; i < 3; i++) {
      await page.keyboard.press("ArrowDown");
      seen.push(await page.evaluate(() => document.activeElement.closest(".row")?.dataset.id));
    }
    assert.deepEqual(seen, ["unstarted", "talk", "working"]);
    assertNoErrors();
  });

  it("marks what ended since it was read, until it is opened", async t => {
    const {page, relay, assertNoErrors} = await open(t, {viewport: MOBILE_VIEWPORT, hasTouch: true});
    const unread = page.locator("#rows .row.unread");
    assert.deepEqual(await unread.evaluateAll(rows => rows.map(row => row.dataset.id)), ["talk"]);
    assert.equal(await page.textContent("#needs"), "5 need you");
    await entry(page, "talk").locator(".row-body").tap();
    await page.locator("#events .message").first().waitFor();
    relay.pushEvent("talk", [{type: "delta", text: "More."}, {type: "done"}], {seq: 9});   // another turn, in front of the reader
    relay.pushRowChange("talk", {done_seq: 9});
    await page.tap("#back");
    await page.waitForFunction(() => !document.querySelector(".row.unread"));
    assert.equal(await page.textContent("#needs"), "4 need you");
    relay.pushRowChange("greek", {done_seq: 5});
    await entry(page, "greek").and(unread).waitFor();
    assert.doesNotMatch(await page.textContent("#settle-finished"), /Settle 7/, "an unread one is not swept");
    await entry(page, "greek").dispatchEvent("contextmenu");
    await page.getByRole("button", {name: "Mark read"}).tap();
    await page.waitForFunction(() => !document.querySelector(".row.unread"));
    await entry(page, "greek").dispatchEvent("contextmenu");
    await page.getByRole("button", {name: "Mark unread"}).tap();
    await page.reload();
    await entry(page, "greek").and(unread).waitFor();
    assertNoErrors();
  });

  it("shows one project alone, and all again", async t => {
    const {page, relay, assertNoErrors} = await open(t, {viewport: MOBILE_VIEWPORT, hasTouch: true});
    const names = () => page.locator("#project-bar .project").evaluateAll(all => all.map(node => [node.querySelector(".name").textContent, node.getAttribute("aria-pressed")]));
    const long = "a-project-with-a-very-long-directory-name-indeed";
    assert.deepEqual(await names(), [["All", "true"], ["Done", "false"], ["server", "false"], [long, "false"]], "first where you are needed");
    await page.locator(`.project[data-project="${long}"]`).tap();
    await page.waitForFunction(() => document.querySelectorAll("#rows .row").length === 1);
    assert.equal(await page.textContent("#needs"), "5 need you", "it still says what waits elsewhere");
    relay.pushRowChange("long", {key: "settled"});
    await entry(page, "talk").waitFor();   // its last session left: all show again
    assert.deepEqual(await names(), [["All", "true"], ["Done", "false"]], "one project is no choice");
    assertNoErrors();
  });

  it("keeps the keyboard on a project that changes places", async t => {
    const {page, relay, assertNoErrors} = await open(t);
    const long = "a-project-with-a-very-long-directory-name-indeed";
    const focused = () => page.evaluate(() => document.activeElement.dataset.project);
    await page.locator('.project[data-project="server"]').focus();
    relay.pushRowChange("long", {key: "question"});
    await page.locator(`.project:nth-child(3)[data-project="${long}"]`).waitFor();   // both need you: by name
    assert.equal(await focused(), "server");
    assertNoErrors();
  });

  it("shows what is done alone, of one project too, and says when that is nothing", async t => {
    const {page, relay, assertNoErrors} = await open(t, {viewport: MOBILE_VIEWPORT, hasTouch: true});
    const long = "a-project-with-a-very-long-directory-name-indeed";
    const button = name => page.locator("#project-bar .project", {hasText: name});
    const headings = () => page.locator("#rows .section h3").allTextContents();
    const places = () => page.locator("#project-bar .project").evaluateAll(all => all.map(node => node.offsetLeft));
    const before = await places();
    await button("Done").tap();
    await page.waitForFunction(() => document.querySelectorAll("#rows .section").length === 1);
    assert.deepEqual(await headings(), ["Done"]);
    assert.equal(await button("Done").getAttribute("aria-pressed"), "true");
    assert.deepEqual(await places(), before, "a second tap finds each where it was");
    await button(long).tap();
    await page.waitForFunction(() => document.querySelectorAll("#rows .row").length === 1);
    relay.pushRowChange("long", {key: "working"});
    await page.locator("#rows").getByText(`No done sessions in ${long}.`).waitFor();
    await button("All").tap();
    await entry(page, "talk").waitFor();
    assert.equal(await button("Done").getAttribute("aria-pressed"), "false");
    assertNoErrors();
  });

  it("goes from one session that needs you to the next, and back to the inbox", async t => {
    const {page, assertNoErrors} = await open(t, {viewport: MOBILE_VIEWPORT, hasTouch: true});
    await entry(page, "talk").locator(".row-body").tap();
    await page.locator("#next-count", {hasText: /^4$/}).waitFor();
    await page.tap("#next");
    await page.locator("#title", {hasText: "Deploy the site"}).waitFor();
    await page.tap("#next");
    await page.locator("#title", {hasText: "Name the release"}).waitFor();
    await page.tap("#back");
    await page.waitForSelector('body[data-view="list"]');
    assertNoErrors();
  });

  it("leaves a session unread whose transcript never came", async t => {
    const relay = new FakeRelay(createGalleryFixture()), handle = relay.handleRpc.bind(relay);
    relay.handleRpc = (ws, msg) => msg.method === "agents/session.history"
      ? ws.send(JSON.stringify({jsonrpc: "2.0", id: msg.id, error: {code: -32603, message: "Store unreadable"}})) : handle(ws, msg);
    const {page} = await open(t, {relay});
    await entry(page, "talk").locator(".row-body").click();
    await page.getByText("Store unreadable").waitFor();
    relay.pushRowChange("talk", {last_time: Date.now() / 1000});
    await page.waitForTimeout(700);
    assert.equal(await page.locator('.row.unread[data-id="talk"]').count(), 1);
  });

  it("reads no turn whose words have not come, and leaves alone what is marked unread", async t => {
    const {page, relay, assertNoErrors} = await open(t);
    const talk = page.locator('.row.unread[data-id="talk"]');
    await entry(page, "talk").locator(".row-body").click();
    await talk.waitFor({state: "detached"});
    relay.pushRowChange("talk", {done_seq: 9});   // the list hears of it first
    await talk.waitFor();
    relay.pushEvent("talk", [{type: "delta", text: "More."}, {type: "done"}], {seq: 9});
    await talk.waitFor({state: "detached"});
    await entry(page, "talk").dispatchEvent("contextmenu");
    await page.getByRole("button", {name: "Mark unread"}).click();
    await talk.waitFor();
    relay.pushRowChange("talk", {title: "Renamed"});
    await talk.locator(".row-title", {hasText: "Renamed"}).waitFor();
    assertNoErrors();
  });

  it("shows a session read in the sidebar when its history comes late, or it widens", async t => {
    const relay = new FakeRelay(createGalleryFixture()), handle = relay.handleRpc.bind(relay), held = Promise.withResolvers();
    relay.handleRpc = (ws, msg) => msg.method === "agents/session.history" && msg.params.id === "talk" ? held.resolve(() => handle(ws, msg)) : handle(ws, msg);
    const {page, assertNoErrors} = await open(t, {relay});
    const talk = page.locator('.row.unread[data-id="talk"]');
    await entry(page, "talk").locator(".row-body").click();
    const answer = await held.promise;
    await page.locator('.row[data-id="talk"][aria-current]').waitFor();
    assert.equal(await talk.count(), 1);
    answer();
    await talk.waitFor({state: "detached"});
    await page.click("#narrow");
    relay.pushEvent("talk", [{type: "delta", text: "Hidden."}, {type: "done"}], {seq: 9});
    relay.pushRowChange("talk", {done_seq: 9});
    await talk.waitFor();
    await page.click("#widen");
    await talk.waitFor({state: "detached"});
    assertNoErrors();
  });

  it("settles nothing while the list is catching up", async t => {
    const {page, relay} = await open(t);
    await page.click("#settle-finished");
    const handle = relay.handleRpc.bind(relay);
    const asked = Promise.withResolvers();
    relay.handleRpc = (ws, msg) => { if (msg.method === "agents/sessions.watch") asked.resolve(); else handle(ws, msg); };
    relay.listRevision += 5;
    relay.pushSessionChange([]);   // a gap: the client asks again
    await asked.promise;
    await page.locator("#row-sheet-actions .btn").click();
    await page.getByText("Nothing settled").waitFor();
    assert.equal(relay.calls("agents/settle").length, 0);
  });

  it("hears what another tab read", async t => {
    const {page, assertNoErrors} = await open(t);
    await page.locator('.row.unread[data-id="talk"]').waitFor();
    await page.evaluate(() => dispatchEvent(new StorageEvent("storage", {key: "romacs-seen:talk", newValue: "99"})));
    await page.waitForFunction(() => !document.querySelector(".row.unread"));
    assertNoErrors();
  });

  it("offers to interrupt only a turn that runs", async t => {
    const {page, assertNoErrors} = await open(t);
    for (const [id, mode] of [["queued", "send"], ["waiting", "send"], ["working", "stop"]]) {
      await entry(page, id).locator(".row-body").click();
      await page.waitForFunction(mode => document.getElementById("send").dataset.mode === mode, mode);
    }
    assertNoErrors();
  });

  for (const [name, viewport] of [["a small phone", {width: 320, height: 568}], ["the sidebar", {width: 800, height: 600}]]) {
    it(`fits its header in ${name} with large counts`, async t => {
      const seed = createGalleryFixture(), at = Date.now() / 1000;
      for (let i = 0; i < 1400; i++) {
        const key = i < 1300 ? "settled" : "completed";
        seed.sessions.push({row: {id: "x" + i, title: "x", cwd: "/a", key, last_time: at, done_seq: 2, seen_seq: i % 2 + 1}, units: []});
      }
      const {page, assertNoErrors} = await open(t, {viewport, relay: new FakeRelay(seed)});
      const [header, last] = await Promise.all([page.locator(".sidebar .header-line").boundingBox(), page.locator("#settled").boundingBox()]);
      assert.ok(last.x + last.width <= header.x + header.width - 8, `${last.x + last.width}`);
      assertNoErrors();
    });
  }

  it("keeps M-x on screen above a keyboard laid over the page", async t => {
    const {page, assertNoErrors} = await open(t, {viewport: {width: 320, height: 568}});
    await page.click("#list .mx");
    await page.locator("#commands").evaluate(dialog => dialog.style.setProperty("--keyboard", "290px"));
    const box = await page.locator("#commands").boundingBox();
    assert.ok(box.y >= 0 && box.y + box.height <= 568 - 290 + 1, JSON.stringify(box));
    assertNoErrors();
  });

  it("groups what M-x offers, and finds all commands once you type", async t => {
    const {page, assertNoErrors} = await open(t, {viewport: MOBILE_VIEWPORT});
    await entry(page, "talk").locator(".row-body").click();
    await page.locator("#events .message").first().waitFor();
    assert.match(await page.textContent("#meta"), /^server\s*·\s*Completed$/, "it says where it belongs");
    await page.click("#thread .mx");
    const names = await page.locator("#completions li > span").allTextContents();
    assert.ok(!names.includes("Choose model"), "it has a button on the page");
    assert.deepEqual(names.slice(0, 7), ["New session", "Rename session", "Jump to latest", "Deploy the site", "Name the release", "Build for macOS", "Never began"]);
    assert.deepEqual(await page.locator("#completions [data-group]").evaluateAll(items => items.map(item => item.dataset.group)), ["Commands", "Needs you", "Sessions"]);
    assert.match(await page.locator("#completions [data-needs]").first().textContent(), / · approve$/);
    await page.fill("#command-query", "choose mod");
    assert.deepEqual(await page.locator("#completions li > span").allTextContents(), ["Choose model"]);
    assertNoErrors();
  });

  it("renames the open session's project when another takes its name", async t => {
    const {page, relay, assertNoErrors} = await open(t, {viewport: MOBILE_VIEWPORT});
    await entry(page, "talk").locator(".row-body").click();
    await page.waitForFunction(() => document.querySelector("#meta .place")?.textContent === "server");
    relay.pushSessionChange([{id: "other", title: "Other", cwd: "/elsewhere/server", key: "completed", last_time: Date.now() / 1000}]);
    await page.waitForFunction(() => /.\/server$/.test(document.querySelector("#meta .place").textContent));
    assertNoErrors();
  });

  it("says before you write that a session ended, and starts another in its place", async t => {
    const {page, assertNoErrors} = await open(t, {viewport: MOBILE_VIEWPORT});
    await entry(page, "talk").locator(".row-body").click();
    await page.locator("#message").waitFor();
    assert.equal(await page.locator("#start-here").isVisible(), false);
    await page.click("#back");
    await entry(page, "ended").locator(".row-body").click();
    await page.click("#start-here");
    await page.waitForSelector('body[data-view="draft"]');
    assertNoErrors();
  });

  it("offers in M-x what there is without a session", async t => {
    const relay = new FakeRelay(createGalleryFixture());
    const {page, assertNoErrors} = await open(t, {relay, viewport: MOBILE_VIEWPORT});
    relay.pushSessionChange([], [...relay.sessions.keys()]);
    await page.waitForFunction(() => !document.querySelector("#rows .row"));
    await page.click("#list .mx");
    assert.deepEqual(await page.locator("#completions li > span").allTextContents(), ["New session"]);
    assertNoErrors();
  });

  it("keeps the prompt still while M-x narrows", async t => {
    const {page, assertNoErrors} = await open(t, {viewport: MOBILE_VIEWPORT});
    await page.click("#list .mx");
    const prompt = () => page.locator("#command-query").boundingBox();
    const before = await prompt();
    for (const query of ["audit", "nothing like this"]) {
      await page.fill("#command-query", query);
      assert.deepEqual(await prompt(), before);
    }
    assert.match(await page.textContent("#commands .of"), /^0\/\d+$/);
    assertNoErrors();
  });
});
