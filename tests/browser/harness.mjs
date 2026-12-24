import {fileURLToPath} from "node:url";
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {FakeRelay} from "./fake-relay.mjs";

const {chromium} = createRequire(import.meta.url)("playwright");
const web = new URL("../../web/", import.meta.url);

export const DESKTOP_VIEWPORT = {width: 1280, height: 800};
export const MOBILE_VIEWPORT = {width: 390, height: 844};

// Route every request inside Playwright. No listening port or live relay.
export async function createBrowserHarness() {
  const browser = await chromium.launch({executablePath: process.env.CHROMIUM_PATH});
  async function openApp({viewport = DESKTOP_VIEWPORT, hasTouch = false, relay = new FakeRelay()} = {}) {
    const page = await browser.newPage({viewport, hasTouch, isMobile: hasTouch});
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on("pageerror", err => errors.push(err.message));
    page.on("console", msg => {
      if (msg.type() === "error") errors.push(msg.text());
    });
    await page.routeWebSocket("**/agents", ws => relay.attachSocket(ws));
    await page.route("**/*", route => {
      const url = new URL(route.request().url());
      if (url.pathname === "/workflows") {
        return route.fulfill({json: relay.getWorkflows(url.searchParams.get("id"))});
      }
      const file = url.pathname.slice(1) || "index.html";
      if (!/^[\w.-]+\.(js|css|html|frag|png|svg|woff2|webmanifest)$/.test(file)) return route.abort();
      return route.fulfill({path: fileURLToPath(new URL(file, web))});
    });
    await page.goto("https://romacs.test/");
    await page.waitForSelector("#rows .row");
    return {page, relay, assertNoErrors: () => assert.deepEqual(errors, []), close: () => page.close()};
  }
  return {openApp, close: () => browser.close()};
}
