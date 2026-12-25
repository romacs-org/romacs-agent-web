// The board's search: its keys, its results as rows change, and its first page.

import assert from "node:assert/strict";
import {after, before, describe, it} from "node:test";
import {MOBILE_VIEWPORT, createBrowserHarness} from "./harness.mjs";
import {FakeRelay, createSampleFixture} from "./fake-relay.mjs";

describe("board search", () => {
  let harness;
  before(async () => { harness = await createBrowserHarness(); });
  after(async () => { await harness?.close(); });

  async function open(t, options) {
    const app = await harness.openApp(options);
    t.after(app.close);
    return app;
  }
  const focused = page => page.evaluate(() =>
    document.activeElement.id || document.activeElement.closest(".row")?.dataset.id || document.activeElement.tagName);
  const titles = page => page.locator("#rows .row-title").allTextContents();
  const showsOnly = (page, title) => page.waitForFunction(title => {
    const shown = [...document.querySelectorAll("#rows .row-title")].map(node => node.textContent);
    return shown.length === 1 && shown[0] === title;
  }, title);

  it("goes from / to a result and back out without the mouse", async t => {
    const {page, assertNoErrors} = await open(t);
    await page.keyboard.press("/");
    assert.equal(await focused(page), "query");
    // Enter at once: the results are this text's, not the last paint's.
    await page.evaluate(() => {
      const field = document.getElementById("query");
      field.value = "checklist codex";
      field.dispatchEvent(new Event("input", {bubbles: true}));
      field.dispatchEvent(new KeyboardEvent("keydown", {key: "Enter", bubbles: true, cancelable: true}));
    });
    assert.equal(await focused(page), "sess-done");
    assert.deepEqual(await titles(page), ["Release checklist"]);
    assert.equal(await page.getAttribute("body", "data-view"), "list");
    await page.keyboard.press("Control+g");
    await page.waitForFunction(() => document.querySelectorAll("#rows .row").length === 3);
    assert.equal(await page.inputValue("#query"), "");

    await page.keyboard.press("Control+s");
    await page.keyboard.type("checklist");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    await page.waitForSelector('body[data-view="thread"]');
    assert.equal(await page.textContent("#title"), "Release checklist");
    assertNoErrors();
  });

  it("moves through the results with C-s, C-p and the arrows", async t => {
    const {page, assertNoErrors} = await open(t);
    await page.click(".search label");
    assert.equal(await focused(page), "query");
    await page.keyboard.type("demo");
    const order = [];
    for (const key of ["Control+s", "Control+s", "ArrowDown", "Control+s", "ArrowUp", "Control+p", "Control+p"]) {
      await page.keyboard.press(key);
      order.push(await focused(page));
    }
    assert.deepEqual(order, ["sess-claude", "sess-done", "sess-settled", "sess-settled", "sess-done", "sess-claude", "query"]);
    assertNoErrors();
  });

  it("leaves / to the composer, and returns there from a search", async t => {
    const {page, assertNoErrors} = await open(t);
    await page.click('.row[data-id="sess-done"] .row-body');
    await page.click("#message");
    await page.keyboard.type("see /tmp");
    assert.equal(await page.inputValue("#message"), "see /tmp");
    await page.keyboard.press("Control+s");
    assert.equal(await focused(page), "query");
    await page.keyboard.type("audit");
    await showsOnly(page, "Audit routing");
    await page.keyboard.press("Escape");
    assert.equal(await focused(page), "message");
    assert.equal(await page.inputValue("#query"), "");
    assertNoErrors();
  });

  it("stays out of dialogs and of a board that is not on screen", async t => {
    const {page, assertNoErrors} = await open(t);
    await page.keyboard.press("Alt+x");
    await page.keyboard.press("Control+s");
    await page.keyboard.type("/");
    assert.equal(await page.inputValue("#commands input"), "/");
    assert.equal(await page.inputValue("#query"), "");
    const ignored = (selector, init) => page.evaluate(([selector, init]) => document.querySelector(selector).dispatchEvent(
      new KeyboardEvent("keydown", {bubbles: true, cancelable: true, ...init})), [selector, init]);
    assert.equal(await ignored("#commands button", {key: "s", ctrlKey: true}), true);
    await page.keyboard.press("Escape");
    // The Enter that ends an IME composition is not the search's.
    assert.equal(await ignored("#query", {key: "Enter", isComposing: true}), true);
    await page.setViewportSize(MOBILE_VIEWPORT);
    await page.click('.row[data-id="sess-done"] .row-body');
    await page.waitForSelector('body[data-view="thread"]');
    await page.evaluate(() => document.activeElement.blur());
    assert.equal(await ignored("body", {key: "/"}), true);
    assertNoErrors();
  });

  it("follows rows that change under a search", async t => {
    const {page, relay, assertNoErrors} = await open(t);
    await page.fill("#query", "routing");
    await showsOnly(page, "Audit routing");
    relay.pushRowChange("sess-done", {title: "Routing notes"});
    await page.locator('.row[data-id="sess-done"]').waitFor();
    relay.pushRowChange("sess-claude", {title: "Audit paths"});
    await showsOnly(page, "Routing notes");
    assertNoErrors();
  });

  it("starts at a clicked session and returns to it, whatever ran before", async t => {
    const {page, assertNoErrors} = await open(t);
    await page.click('.row[data-id="sess-claude"] .row-body');
    await page.click("#message");
    await page.keyboard.press("Control+s");
    await page.keyboard.press("Escape");
    assert.equal(await focused(page), "message");
    await page.click('.row[data-id="sess-claude"] .row-body');
    await page.keyboard.press("Control+s");
    assert.equal(await focused(page), "query");
    await page.keyboard.type("checklist");
    await showsOnly(page, "Release checklist");
    await page.keyboard.press("Escape");
    assert.equal(await focused(page), "sess-claude");
    assertNoErrors();
  });

  it("remembers where it began through M-x", async t => {
    const {page, assertNoErrors} = await open(t);
    await page.click('.row[data-id="sess-done"] .row-body');
    await page.click("#message");
    await page.keyboard.press("Control+s");
    await page.keyboard.type("audit");
    await page.keyboard.press("Alt+x");
    await page.keyboard.press("Escape");
    assert.equal(await focused(page), "query");
    await page.keyboard.press("Escape");
    assert.equal(await focused(page), "message");
    assertNoErrors();
  });

  it("answers C-s under Caps Lock and a Greek layout", async t => {
    const {page, assertNoErrors} = await open(t);
    for (const key of ["S", "σ"]) {
      await page.evaluate(key => {
        document.activeElement.blur();
        document.body.dispatchEvent(new KeyboardEvent("keydown", {key, code: "KeyS", ctrlKey: true, bubbles: true}));
      }, key);
      assert.equal(await focused(page), "query", key);
    }
    assertNoErrors();
  });

  it("keeps the keys when the focused result goes", async t => {
    const {page, relay, assertNoErrors} = await open(t);
    await page.keyboard.press("/");
    await page.keyboard.type("demo");
    await page.keyboard.press("Enter");
    assert.equal(await focused(page), "sess-claude");
    relay.pushRowChange("sess-claude", {cwd: "/elsewhere"});
    await page.locator('.row[data-id="sess-claude"]').waitFor({state: "detached"});
    assert.equal(await focused(page), "sess-done");
    for (const id of ["sess-done", "sess-settled"]) relay.pushRowChange(id, {cwd: "/elsewhere"});
    await page.locator("#rows .empty").waitFor();
    assert.equal(await page.textContent("#list-label"), "0 matches");
    await page.keyboard.press("Escape");
    assert.equal(await page.inputValue("#query"), "");
    assertNoErrors();
  });

  it("does not read every session again for each letter", async t => {
    const seed = createSampleFixture();
    for (let i = 0; i < 1000; i++) seed.sessions.push({row: {id: "c" + i, parent: "sess-done", title: "Child", cwd: "/tmp/demo/alpha", key: "settled"}, units: []});
    const {page, assertNoErrors} = await open(t, {relay: new FakeRelay(seed)});
    await page.evaluate(() => {
      const set = Map.prototype.set;
      window.sets = 0;
      Map.prototype.set = function (...args) { window.sets++; return set.apply(this, args); };
    });
    await page.fill("#query", "audit");
    await showsOnly(page, "Audit routing");
    const sets = await page.evaluate(() => window.sets);
    assert.ok(sets > 0 && sets < 100, `${sets} entries indexed`);
    assertNoErrors();
  });

  it("comes back to a row far down a long list, and to nothing when it began nowhere", async t => {
    const seed = createSampleFixture();
    for (let i = 0; i < 130; i++) {
      seed.sessions.push({row: {id: "n" + i, title: "Needle " + i, cwd: "/tmp/demo/alpha", key: "completed", last_time: 1000 - i}, units: []});
    }
    const {page, assertNoErrors} = await open(t, {relay: new FakeRelay(seed)});
    await page.focus("#query");
    await page.keyboard.press("Escape");
    assert.equal(await focused(page), "BODY");
    await page.locator('.row[data-id="n80"] .row-body').focus();
    await page.keyboard.press("Control+s");
    await page.keyboard.type("audit");
    await showsOnly(page, "Audit routing");
    await page.keyboard.press("Escape");
    assert.equal(await focused(page), "n80");
    assert.ok(await page.evaluate(() => {
      const row = document.activeElement.getBoundingClientRect(), list = document.getElementById("rows").getBoundingClientRect();
      return row.top >= list.top && row.bottom <= list.bottom;
    }));
    assertNoErrors();
  });

  it("draws the first matches, and the rest on request", async t => {
    const seed = createSampleFixture();
    for (let i = 0; i < 80; i++) {
      seed.sessions.push({row: {id: "n" + i, title: "Needle " + i, cwd: "/tmp/demo/alpha", key: "settled", last_time: 1000 - i}, units: []});
    }
    const {page, assertNoErrors} = await open(t, {relay: new FakeRelay(seed)});
    await page.fill("#query", "needle");
    const more = page.locator(".show-more");
    await more.waitFor();
    assert.equal(await more.textContent(), "Show more · 50 not shown");
    assert.equal((await titles(page))[0], "Needle 0");
    assert.equal(await page.textContent("#list-label"), "80 matches");
    await page.locator('.row[data-id="n29"] .row-body').focus();
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await more.waitFor({state: "detached"});
    assert.equal(await page.locator("#rows .row").count(), 80);
    assert.equal(await focused(page), "n30");
    await page.evaluate(() => { document.getElementById("rows").scrollTop = 900; });
    await page.fill("#query", "needle 7");
    await more.waitFor({state: "detached"});
    await page.waitForFunction(() => document.querySelectorAll("#rows .row").length < 80);
    assert.equal(await page.evaluate(() => document.getElementById("rows").scrollTop), 0);
    assertNoErrors();
  });
});
