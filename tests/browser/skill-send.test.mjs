import assert from "node:assert/strict";
import {it} from "node:test";
import {FakeRelay} from "./fake-relay.mjs";
import {createBrowserHarness} from "./harness.mjs";

for (const name of ["$3d-art", "$-tool"]) {
  it(`revalidates restored Claude skill ${name} before an immediate send`, async t => {
    const harness = await createBrowserHarness();
    const items = [{text: name, description: "Draw"}];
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
    await page.fill("#message", "Use $");
    await page.getByRole("option", {name}).click();
    await page.reload();
    await page.waitForSelector("#message");
    assert.equal(await page.inputValue("#message"), `Use ${name} `);
    if (name === "$-tool") {
      const popup = page.waitForEvent("popup");
      await page.evaluate(() => { window.open("about:blank"); });
      const other = await popup;
      await other.evaluate(() => {
        localStorage.setItem("romacs-draft:id:sess-claude", "Ordinary text");
        localStorage.removeItem("romacs-skills:sess-claude");
      });
      await other.close();
    }
    const before = relay.calls("agents/complete").length;
    pending = true;
    await page.click("#send");
    await page.waitForFunction(() => document.querySelector("#message").value === "");
    assert.equal(relay.calls("agents/complete").length, before + 2);
    assert.equal(relay.calls("agents/send").length, 1);
    app.assertNoErrors();
  });
}

it("sends ordinary dollar text when discovery fails", async t => {
  const harness = await createBrowserHarness();
  const relay = new FakeRelay(undefined, {complete(_, reply) { reply({items: [], error: "Offline"}); }});
  const app = await harness.openApp({relay});
  t.after(async () => { await app.close(); await harness.close(); });
  const {page} = app;
  await page.click('.row[data-id="sess-claude"] .row-body');
  await page.fill("#message", "Costs $5");
  await page.getByText("Offline", {exact: true}).waitFor();
  await page.click("#send");
  await page.waitForFunction(() => document.querySelector("#message").value === "");
  assert.equal(relay.calls("agents/send").length, 1);
  app.assertNoErrors();
});
