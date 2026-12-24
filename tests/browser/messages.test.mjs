// What sessions say to each other, in the transcript.

import assert from "node:assert/strict";
import {after, before, describe, it} from "node:test";
import {MOBILE_VIEWPORT, createBrowserHarness} from "./harness.mjs";
import {FakeRelay} from "./fake-relay.mjs";
import {createGalleryFixture} from "./gallery.mjs";

describe("messages between sessions", () => {
  let harness;
  before(async () => { harness = await createBrowserHarness(); });
  after(async () => { await harness?.close(); });

  async function read(t, options = {}) {
    const app = await harness.openApp({viewport: MOBILE_VIEWPORT, relay: new FakeRelay(createGalleryFixture()), ...options});
    t.after(app.close);
    await app.page.click('.row[data-id="talk"] .row-body');
    await app.page.locator("#events .entry").first().waitFor();
    if (await app.page.isVisible("#earlier")) await app.page.click("#earlier");
    await app.page.locator("#earlier").waitFor({state: "hidden"});
    return app;
  }

  it("shows both sides, who and how it went", async t => {
    const {page, assertNoErrors} = await read(t);
    const heads = await page.locator("#events .message").evaluateAll(cards => cards.map(card =>
      [card.classList.contains("sent") ? "sent" : "came", card.querySelector(".who").textContent, card.querySelector(".state")?.textContent || ""]));
    assert.deepEqual(heads, [
      ["sent", "⑂ Check the parser", "opus-4"],
      ["came", "← Check the parser", "completed"],
      ["sent", "→ Check the parser", ""],
      ["came", "← Release notes", ""],
      ["came", "← Check the parser", "failed"],
    ]);
    assert.match(await page.locator(".message.sent").nth(1).textContent(), /Fixed\. Look again\?/);
    const hues = await page.locator("#events .message").evaluateAll(cards => cards.map(card => card.dataset.hue));
    assert.deepEqual(hues, ["0", "0", "0", "1", "0"], "one session keeps one colour");
    const column = await page.locator("#events").boundingBox();
    for (const box of await page.locator("#events .call-row:visible, #events .message").evaluateAll(all => all.map(node => {
      const {left, right} = node.getBoundingClientRect(); return {left, right};
    }))) assert.ok(box.left >= column.x && box.right <= column.x + column.width + 1, "inside the column");
    assertNoErrors();
  });

  it("opens the session a message names, and comes back", async t => {
    const {page, assertNoErrors} = await read(t);
    await page.locator(".message .who", {hasText: "Release notes"}).click();
    await page.getByText("Release notes is not in Romacs' list.").waitFor();
    await page.locator(".message.incoming button.who").first().click();
    await page.waitForFunction(() => document.getElementById("title").textContent === "Check the parser");
    await page.goBack();
    await page.waitForFunction(() => document.getElementById("title").textContent === "Fix the parser");
    assertNoErrors();
  });

  it("narrows to the messages, live ones too, and widens again", async t => {
    const {page, relay, assertNoErrors} = await read(t);
    assert.equal(await page.textContent("#narrow-count"), "5");
    await page.click("#narrow");
    assert.equal(await page.locator("#events .entry.prompt").first().isVisible(), false);
    assert.equal(await page.locator("#events .message").first().isVisible(), true);
    relay.pushEvent("talk", [{type: "input", text: "x", messages: [{kind: "child", from: {session: "worker", name: "Check the parser"}, text: "Looks right now."}]}]);
    await page.getByText("Looks right now.").waitFor();
    assert.equal(await page.textContent("#narrowed-count"), "6 messages between agents");
    await page.keyboard.press("Alt+x");
    await page.fill("#command-query", "widen");
    await page.keyboard.press("Enter");
    assert.equal(await page.locator("#events .entry.prompt").first().isVisible(), true);
    await page.click("#narrow");
    await page.click("#back");
    await page.click('.row[data-id="greek"] .row-body');
    assert.equal(await page.locator("#events .entry.prompt").first().isVisible(), true, "another session starts wide");
    assert.equal(await page.isVisible("#narrow"), false);
    assertNoErrors();
  });

  it("keeps what a subagent sent when narrowed, and leaves out the harness's own notices", async t => {
    const {page, relay, assertNoErrors} = await read(t);
    relay.pushEvent("talk", [
      {type: "tool", id: "a", state: "started", name: "Agent", input: {description: "Look around"}},
      {type: "tool", id: "b", parent: "a", state: "started", name: "SendMessage", input: {to: "scout", message: "Found it"}},
      {type: "tool", id: "b", parent: "a", state: "completed", name: null, input: null, output: "{}"},
      {type: "tool", id: "c", parent: "a", state: "started", name: "Bash", input: {command: "ls"}},
      {type: "arrival", from: "background task", state: "completed", text: "Build finished", full: "<task-notification>raw</task-notification>"},
    ]);
    await page.getByText("background task completed: Build finished").waitFor();
    assert.equal(await page.getByText("task-notification").count(), 0);
    assert.equal(await page.textContent("#narrow-count"), "6");
    await page.click("#narrow");
    assert.equal(await page.locator("#events .message:visible").count(), 6);
    assert.equal(await page.locator("#events :is(.call-row, .note):visible").count(), 0);
    assert.equal(await page.locator(".message .who", {hasText: "scout"}).evaluate(node => node.tagName), "SPAN", "a subagent is no session");
    assertNoErrors();
  });

  it("shows a long message whole on a tap", async t => {
    const {page, assertNoErrors} = await read(t);
    const card = page.locator(".message.long").first(), quote = card.locator(".quote");
    const height = () => quote.evaluate(node => node.offsetHeight);
    const cut = await height();
    await quote.click();
    assert.ok(await height() > cut);
    await card.locator(".more").click();
    assert.equal(await height(), cut);
    assertNoErrors();
  });
});
