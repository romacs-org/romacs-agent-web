import assert from "node:assert/strict";
import {it} from "node:test";
import {FakeRelay} from "./fake-relay.mjs";
import {createBrowserHarness} from "./harness.mjs";

it("revalidates restored Claude skills before an immediate send", async t => {
  const harness = await createBrowserHarness();
  const items = [{text: "$3d-art", description: "Draw"}];
  let pending = false;
  const relay = new FakeRelay(undefined, {complete(params, reply) {
    if (pending) {
      pending = false;
      reply({pending: true, items: []});
    } else reply({items});
  }});
  const app = await harness.openApp({relay});
  t.after(async () => { await app.close(); await harness.close(); });
  const {page} = app;
  await page.click('.row[data-id="sess-claude"] .row-body');
  await page.fill("#message", "Use $3d");
  await page.getByRole("option", {name: /3d-art/}).click();
  await page.reload();
  await page.waitForSelector("#message");
  assert.equal(await page.inputValue("#message"), "Use $3d-art ");
  const before = relay.calls("agents/complete").length;
  pending = true;
  await page.click("#send");
  await page.waitForFunction(() => document.querySelector("#message").value === "");
  assert.equal(relay.calls("agents/complete").length, before + 2);
  assert.equal(relay.calls("agents/send").length, 1);
  app.assertNoErrors();
});
