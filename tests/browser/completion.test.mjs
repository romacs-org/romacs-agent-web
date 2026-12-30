import assert from "node:assert/strict";
import {after, before, describe, it} from "node:test";
import {FakeRelay} from "./fake-relay.mjs";
import {createBrowserHarness, MOBILE_VIEWPORT} from "./harness.mjs";

const choices = (...items) => ({items: items.map(item => ({description: "", ...item}))});

describe("composer completion", {timeout: 60000}, () => {
  let harness;
  before(async () => { harness = await createBrowserHarness(); });
  after(async () => harness?.close());

  async function open(t, complete, draft = false, mobile = draft) {
    const relay = new FakeRelay(undefined, {complete});
    const app = await harness.openApp(mobile ? {relay, viewport: MOBILE_VIEWPORT, hasTouch: true} : {relay});
    t.after(app.close);
    const {page} = app;
    if (draft) {
      await page.tap("#new");
      await page.locator("#draft-project", {hasText: "alpha"}).waitFor();
    } else {
      await page.click('.row[data-id="sess-done"] .row-body');
    }
    const input = page.locator(draft ? "#draft-message" : "#message");
    await input.waitFor();
    t.after(() => {
      app.assertNoErrors();
      if (complete) {
        assert.equal(relay.calls("agents/send").length, 0);
        assert.equal(relay.calls("agents/start").length, 0);
      }
    });
    return {
      page, input, relay, menu: page.getByRole("listbox"),
      option: text => page.getByRole("option").filter({hasText: text}),
      requests: () => relay.calls("agents/complete").map(call => call.params),
    };
  }

  for (const draft of [false, true]) {
    it(`filters skills during predictive typing in the ${draft ? "draft" : "thread"}`, async t => {
      const {page, input, option, requests} = await open(t, ({query}, reply) =>
        reply(choices({text: "$review-loop", description: query || "All skills"})), draft, true);
      await page.setViewportSize({width: 390, height: 510});
      const keyboard = await page.context().newCDPSession(page);
      const suffix = draft ? "\nlater" : "";
      await input.fill(suffix);
      await input.press("Control+Home");
      await page.keyboard.insertText("$");
      await option("All skills").waitFor();
      for (const text of ["re", "review"]) {
        await keyboard.send("Input.imeSetComposition", {
          text, selectionStart: text.length, selectionEnd: text.length,
        });
        await page.getByText(text, {exact: true}).waitFor();
        assert.equal(requests().at(-1).query, text);
      }
      await page.clock.install();
      const count = requests().length;
      await option("$review-loop").tap();
      const accepted = "$review-loop" + (suffix ? "" : " ");
      assert.equal(await input.inputValue(), accepted + suffix);
      await page.clock.runFor(250);
      assert.equal(requests().length, count);
      await keyboard.send("Input.imeSetComposition", {text: "next", selectionStart: 4, selectionEnd: 4});
      assert.equal(await input.inputValue(), accepted + "next" + suffix);
    });

    it(`keeps mobile skill results readable and stable in the ${draft ? "draft" : "thread"}`, async t => {
      const pending = Promise.withResolvers();
      const description = "Review Emacs Lisp against the conventions of the local Emacs checkout. ".repeat(3);
      const {page, input, option} = await open(t, ({query}, reply) => {
        if (query === "em") return pending.resolve(reply);
        reply(choices({text: "$emacs-lisp-development", description},
          {text: "$emacs-lisp-review", description}, {text: "$emacs-ui"}));
      }, draft, true);
      await page.setViewportSize({width: 360, height: 480});
      const before = await input.boundingBox();
      await input.fill("$e");
      const first = option("$emacs-lisp-development");
      await first.waitFor();
      const name = first.locator("span").first();
      assert.ok(await name.evaluate(node => node.scrollWidth <= node.clientWidth &&
        node.offsetHeight < 30), "the skill name fits on one line");
      const row = await first.boundingBox();
      assert.ok(row.height >= 44 && row.height <= 68, "compact touch target");
      assert.ok(row.y >= 0 && row.y + row.height <= 480);
      assert.deepEqual(await input.boundingBox(), before);
      await page.keyboard.insertText("m");
      const reply = await pending.promise;
      assert.ok(await first.isVisible());
      assert.deepEqual(await input.boundingBox(), before);
      await page.touchscreen.tap(row.x + 30, row.y + 20);
      assert.equal(await input.inputValue(), "$em");
      reply(choices({text: "$emacs-lisp-review", description}));
      await first.waitFor({state: "hidden"});
      await option("$emacs-lisp-review").tap();
      assert.equal(await input.inputValue(), "$emacs-lisp-review ");
      assert.ok(await input.evaluate(node => document.activeElement === node));
    });
  }

  it("keeps the first result below the header in a tall draft and scrolls keyboard choices", async t => {
    const items = Array.from({length: 12}, (_, i) => ({text: "$example-" + i}));
    const {page, input, option} = await open(t, (_, reply) => reply(choices(...items)), true);
    await page.setViewportSize({width: 390, height: 320});
    await input.fill("line\n".repeat(30) + "$");
    const first = option("$example-0");
    await first.waitFor();
    await page.locator(".draft-center").evaluate(node => { node.scrollTop = node.scrollHeight; });
    const header = await page.locator("#draft header").boundingBox();
    assert.ok((await first.boundingBox()).y >= header.y + header.height);
    await input.press("ArrowUp");
    const last = await option("$example-11").boundingBox();
    const menu = page.locator("#draft .completion");
    const bounds = await menu.boundingBox();
    assert.ok(last.y + last.height <= bounds.y + bounds.height);
    await page.keyboard.insertText("e");
    await page.waitForFunction(() => document.querySelector("#draft .completion").scrollTop === 0);
  });

  it("keeps normal keyboard sending on older services", async t => {
    const {page, input, relay, requests} = await open(t);
    await input.fill("@file");
    await input.press("Control+Enter");
    await page.waitForFunction(() => document.querySelector("#message").value === "");
    assert.equal(relay.calls("agents/send")[0].params.text, "@file");
    assert.deepEqual(requests(), []);
  });

  it("selects by keyboard, retains focus and saves the completed draft", async t => {
    const {page, input, option, requests} = await open(t, (_, reply) =>
      reply(choices({text: "$review"}, {text: "$rewrite", description: "Rewrite prose"})));
    await input.fill("Use $re");
    await option("$rewrite").waitFor();
    const {id, trigger, query} = requests()[0];
    assert.deepEqual({id, trigger, query}, {id: "sess-done", trigger: "$", query: "re"});
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    assert.equal(await input.inputValue(), "Use $rewrite ");
    assert.ok(await input.evaluate(node => document.activeElement === node));
    await page.reload();
    await page.waitForSelector("#message");
    assert.equal(await input.inputValue(), "Use $rewrite ");
  });

  it("completes a digit-leading skill", async t => {
    const {input, option, requests} = await open(t, (_, reply) => reply(choices({text: "$3d-art"})));
    await input.fill("Use $3");
    await option("$3d-art").click();
    assert.equal(requests()[0].query, "3");
    assert.equal(await input.inputValue(), "Use $3d-art ");
  });

  for (const suffix of ["", " later"]) {
    it(`continues directory completion ${suffix ? "before existing text" : "at draft end"}`, async t => {
      const {page, input, option, requests} = await open(t, ({query}, reply) =>
        reply(choices({text: query === "notes/" ? "@notes/todo" : "@notes/"})));
      await input.fill(suffix);
      await input.press("Control+Home");
      await page.keyboard.insertText("Read @n");
      await option("@notes/").waitFor();
      await input.press("Tab");
      assert.equal(await input.inputValue(), "Read @notes/" + suffix);
      assert.equal(await input.evaluate(node => node.selectionEnd), "Read @notes/".length);
      await option("@notes/todo").waitFor();
      assert.deepEqual(requests().map(p => p.query), ["n", "notes/"]);
      await input.press("Enter");
      assert.equal(await input.inputValue(), "Read @notes/todo" + (suffix || " "));
    });
  }

  it("keeps a spaced directory through typing before existing text", async t => {
    const {page, input, option, requests} = await open(t, ({query}, reply) =>
      reply(choices({text: query === "M" ? "@My Notes/" :
        query === "My Notes/" ? "@My Notes/index" : "@My Notes/todo"})));
    await input.fill(" later");
    await input.press("Control+Home");
    await page.keyboard.insertText("Read @M");
    await option("@My Notes/").click();
    await option("@My Notes/index").waitFor();
    await page.keyboard.type("to");
    await option("@My Notes/todo").waitFor();
    assert.deepEqual(requests().map(p => p.query), ["M", "My Notes/", "My Notes/to"]);
    await input.press("Tab");
    assert.equal(await input.inputValue(), "Read @My Notes/todo later");
  });

  it("forgets a spaced directory on Escape", async t => {
    const {page, input, option, requests} = await open(t, ({query}, reply) =>
      reply(choices({text: query === "M" ? "@My Notes/" : "@My Notes/todo"})));
    await input.fill("@M");
    await option("@My Notes/").click();
    await option("@My Notes/todo").waitFor();
    await page.clock.install();
    await input.press("Escape");
    await input.press("t");
    await page.clock.runFor(500);
    assert.deepEqual(requests().map(p => p.query), ["M", "My Notes/"]);
    assert.equal(await input.inputValue(), "@My Notes/t");
  });

  it("accepts once before a newline and leaves the next Enter alone", async t => {
    const {page, input, option, requests} = await open(t, (_, reply) =>
      reply(choices({text: "$review"})));
    await input.fill("\nnext");
    await input.press("Control+Home");
    await page.keyboard.insertText("$re");
    await option("$review").waitFor();
    await page.clock.install();
    await input.press("Enter");
    await page.clock.runFor(500);
    assert.equal(requests().length, 1);
    await input.press("Enter");
    assert.equal(await input.inputValue(), "$review\n\nnext");
  });

  it("opens the new project's model picker by touch without starting a session", async t => {
    const {page, input, option, requests} = await open(t, (_, reply) =>
      reply(choices({text: "/model", picker: "model"})), true);
    await page.tap("#draft-project");
    await page.locator("#project-list .project-item", {hasText: "beta"}).tap();
    await input.fill("/mo");
    await option("/model").tap();
    await page.locator("#draft-models").waitFor();
    const params = requests().at(-1);
    assert.equal(params.cwd, "/tmp/demo/beta");
    assert.equal(params.id, undefined);
    assert.ok(params.pickers.includes("model"));
    assert.equal(params.trigger, "/");
    assert.equal(params.query, "mo");
    assert.ok(params.atStart && params.atEnd && params.lineStart);
    assert.equal(params.hasDirective, false);
  });

  it("fetches issues only by explicit choice and polls without fetching again", async t => {
    let fetching = false;
    const {input, option, requests} = await open(t, (params, reply) => {
      if (params.fetch) {
        fetching = true;
        return reply({items: [], pending: true});
      }
      reply(choices(fetching ? {text: "#42"} : {text: "#fetch", fetch: true}));
    });
    await input.fill("#");
    await option("#fetch").click();
    await option("#42").waitFor();
    assert.equal(await input.inputValue(), "#");
    assert.equal(requests().filter(p => p.fetch).length, 1);
    assert.ok(requests().every(p => p.trigger === "#" && p.query === ""));
    await option("#42").click();
    assert.equal(await input.inputValue(), "#42 ");
  });

  it("ignores a delayed reference after editing and inserts a fresh resolution", async t => {
    const first = Promise.withResolvers();
    const {page, input, option, requests} = await open(t, (params, reply) => {
      if (!params.resolve) return reply(choices({text: "@notes", ref: params.query, description: params.query === "n" ? "old" : "fresh"}));
      if (params.resolve === "n") return first.resolve(reply);
      reply({insert: "selected notes"});
    });
    await input.fill("Read @n");
    await option("@notes").click();
    const late = await first.promise;
    await input.fill("Read @no");
    await option("fresh").waitFor();
    late({insert: "stale notes"});
    await option("@notes").click();
    await page.waitForFunction(() => document.querySelector("#message").value === "Read selected notes ");
    assert.deepEqual(requests().filter(p => p.resolve).map(p => p.resolve), ["n", "no"]);
  });

  it("invalidates slash choices when the tray changes and sends only attachment facts", async t => {
    const {page, input, option, menu, requests} = await open(t, (_, reply) =>
      reply(choices({text: "/model", picker: "model"})));
    const upload = Promise.withResolvers();
    await page.route("**/upload", route => upload.resolve(route));
    await input.fill("/m");
    await option("/model").waitFor();
    await page.setInputFiles("#attach-file", "web/icon-192.png");
    const route = await upload.promise;
    await menu.waitFor({state: "hidden"});
    await input.fill("/mo");
    await option("/model").waitFor();
    assert.ok(requests().at(-1).hasNativeImages && requests().at(-1).appendsText);
    await route.fulfill({json: {path: "/qa/private.png"}});
    await page.waitForSelector("#attachments .attach-chip:not(.uploading)");
    await menu.waitFor({state: "hidden"});
    await input.fill("/mod");
    await option("/model").waitFor();
    const params = requests().at(-1);
    assert.equal(params.query, "mod");
    assert.equal(params.hasNativeImages, true);
    assert.equal(params.appendsText, false);
    assert.doesNotMatch(JSON.stringify(requests()), /private\.png/);
    await input.press("Escape");
    await menu.waitFor({state: "hidden"});
  });
});
