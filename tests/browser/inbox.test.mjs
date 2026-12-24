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
        return JSON.stringify([row.offsetHeight, ...[".row-top", ".row-state", ".row-foot"].map(line => {
          const box = row.querySelector(line).getBoundingClientRect();
          return [Math.round(box.top - top), Math.round(box.height)];
        }), row.scrollWidth <= row.clientWidth, row.querySelector(".row-state").textContent !== ""]);
      }));
      assert.ok(shapes.length > 18);
      assert.equal(new Set(shapes).size, 1, [...new Set(shapes)].join("\n"));
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "nothing is wider than the screen");
      assertNoErrors();
    });
  }

  it("moves nothing in an entry when its tool changes", async t => {
    const {page, relay, assertNoErrors} = await open(t);
    const places = () => entry(page, "working").evaluate(row => [".row-title", ".row-time", ".row-state", ".row-project"]
      .map(part => { const {x, y, width} = row.querySelector(part).getBoundingClientRect(); return [x, y, width]; }));
    const before = await places();
    for (const activity of ["Edit", null, "Grep"]) {
      relay.pushRowChange("working", {activity, last_time: Date.now() / 1000});
      await entry(page, "working").locator(".row-doing", {hasText: activity || "thinking"}).waitFor();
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
    assert.deepEqual(seen, ["unstarted", "working", "thinking"]);
    assertNoErrors();
  });

  it("marks what ended since it was read, until it is opened", async t => {
    const {page, relay, assertNoErrors} = await open(t, {viewport: MOBILE_VIEWPORT, hasTouch: true});
    const unread = page.locator("#rows .row.unread");
    assert.deepEqual(await unread.evaluateAll(rows => rows.map(row => row.dataset.id)), ["talk"]);
    assert.equal(await page.textContent("#unread"), "1 unread");
    await entry(page, "talk").locator(".row-body").tap();
    await page.locator("#events .message").first().waitFor();
    relay.pushRowChange("talk", {done_seq: 9});   // it ends another turn in front of the reader
    await page.tap("#back");
    await page.waitForFunction(() => !document.querySelector(".row.unread"));
    assert.equal(await page.textContent("#unread"), "");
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
