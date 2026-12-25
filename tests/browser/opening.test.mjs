// Opening a session: its end first, the rest above it, and those likely to be opened fetched before.

import assert from "node:assert/strict";
import {after, before, describe, it} from "node:test";
import {MOBILE_VIEWPORT, createBrowserHarness} from "./harness.mjs";
import {FakeRelay, createSampleFixture} from "./fake-relay.mjs";

const ID = "sess-done", OPEN = `.row[data-id="${ID}"] .row-body`;

// Turns, each with calls and words that name it; the last call can still run.
function history(turns, {running = false} = {}) {
  const units = [];
  const add = (...events) => units.push({seq: units.length + 1, events});
  for (let turn = 1; turn <= turns; turn++) {
    add({type: "input", text: `Prompt ${turn}`});
    for (let step = 1; step <= 4; step++) {
      const id = `call-${turn}-${step}`;
      add({type: "delta", text: `Turn ${turn}, step ${step}. ${"A line of it. ".repeat(12)}`}, {type: "message-end"});
      add({type: "tool", state: "started", id, name: "Read", input: {file_path: `/tmp/${id}`}});
      if (!running || turn < turns || step < 4) add({type: "tool", state: "ended", id, name: "Read", output: "fine"});
    }
    if (!running || turn < turns) add({type: "delta", text: `Answer ${turn}.`}, {type: "message-end"}, {type: "done", duration: 1});
  }
  return units;
}

function relayWith(units, row = {}) {
  const fixture = createSampleFixture();
  const session = fixture.sessions.find(each => each.row.id === ID);
  Object.assign(session, {units, cursor: {...session.cursor, seq: units.length}});
  Object.assign(session.row, {done_seq: units.length, pending: 0}, row);
  return new FakeRelay(fixture);
}

// Ran in the page: holds back all but the first drawing until `go` is called.
const holdFilling = () => {
  const real = window.requestAnimationFrame.bind(window), kept = [];
  let holding = true;
  window.requestAnimationFrame = fn => holding && fn.name === "fillSoon" ? kept.push(fn) : real(fn);
  window.go = () => { holding = false; kept.splice(0).forEach(real); };
};
const prompts = page => page.locator("#events .entry.prompt .words").allTextContents();
const all = turns => Array.from({length: turns}, (_, i) => `Prompt ${i + 1}`);
const filled = (page, turns) => page.waitForFunction(count => document.querySelectorAll("#events .entry.prompt").length === count, turns);

describe("opening a session", () => {
  let harness;
  before(async () => { harness = await createBrowserHarness(); });
  after(async () => { await harness?.close(); });

  async function phone(t, relay) {
    // Every turn of the history, as Romacs gives a session's logs.
    const handle = relay.handleRpc.bind(relay);
    relay.handleRpc = (ws, msg) => handle(ws, msg.params?.turns ? {...msg, params: {...msg.params, turns: 50}} : msg);
    const app = await harness.openApp({viewport: MOBILE_VIEWPORT, hasTouch: true, relay});
    t.after(app.close);
    return app;
  }

  it("draws a history in pieces as it does in one go", async t => {
    const {page, assertNoErrors} = await phone(t, new FakeRelay());
    const differ = await page.evaluate(async () => {
      const {Chat} = await import("/chat.js"), {pieces} = await import("/pieces.js");
      let seed = 7;
      const random = n => (seed = seed * 48271 % 2147483647) % n;
      // Whatever a session can write, in any order it can come in.
      function generate(length) {
        const units = [], open = [], over = [];
        let calls = 0;
        const parent = () => open.length && !random(4) ? {parent: open[random(open.length)]} : {};
        const kinds = [
          () => [{type: "input", text: "Go on", steer: !random(3)}],
          () => [{type: "delta", text: `Some words ${random(99)}. `, ...parent()}],
          () => [{type: "delta", text: "A reply.\n\nOf two."}, {type: "message-end"}],
          () => [{type: "thinking", text: `A thought.\n\nSaid ${random(99)}.`}],
          () => [{type: "message-end"}],
          () => { const id = `c${++calls}`; const event = {type: "tool", state: "started", id, name: random(3) ? "Bash" : "Agent", input: {command: "ls"}, ...parent()}; open.push(id); return [event]; },
          () => open.length ? [{type: "tool-output", id: open[random(open.length)], text: "a line\n"}] : [],
          () => { if (!open.length) return []; const [id] = open.splice(random(open.length), 1); over.push(id); return [{type: "tool", state: random(5) ? "ended" : "failed", id, name: "Bash", output: "x"}]; },
          () => over.length ? [{type: "task", state: "started", id: over.at(-1), task: `t${over.at(-1)}`}] : [],
          () => over.length ? [{type: "task", state: "completed", task: `t${over[random(over.length)]}`, summary: "Did it"}] : [],
          () => [{type: "arrival", from: "background task", state: "done", text: "It ran"}],
          () => [{type: "arrival", from: "Other", text: "News"}],
          () => [{type: "status", text: "a note"}],
          () => { over.push(...open.splice(0)); return [{type: "done", duration: 2}]; },
        ];
        for (let i = 0; i < length; i++) units.push({seq: i, events: kinds[random(kinds.length)]()});
        return units;
      }
      const draw = (chat, units) => { for (const unit of units) for (const event of unit.events) chat.draw(event); if (chat.stream) chat.flushNow(chat.stream); };
      const wrong = [];
      let cuts = 0;
      for (let round = 0; round < 400; round++) {
        const units = generate(10 + random(80)), at = units.length - random(6);
        const inOne = new Chat(document.createElement("div")), inPieces = new Chat(document.createElement("div"));
        draw(inOne, units);
        // The last units come live, while the older pieces are still to be drawn.
        const cut = pieces(units.slice(0, at), 1 + random(12));
        cuts += cut.length - 1;
        draw(inPieces, cut.pop());
        while (cut.length) inPieces.drawAbove(cut.pop().flatMap(unit => unit.events));
        draw(inPieces, units.slice(at));
        if (inOne.root.innerHTML !== inPieces.root.innerHTML) wrong.push({round, units: JSON.stringify(units)});
      }
      return {cuts, wrong: wrong.length, first: wrong[0]};
    });
    assert.deepEqual({wrong: differ.wrong, first: differ.first}, {wrong: 0, first: undefined});
    assert.ok(differ.cuts > 800, `only ${differ.cuts} cuts were tried`);
    assertNoErrors();
  });

  it("shows the end first and stays there while the rest comes above", async t => {
    const {page, assertNoErrors} = await phone(t, relayWith(history(12)));
    await page.evaluate(holdFilling);
    await page.tap(OPEN);
    await page.getByText("Answer 12.").waitFor();
    const first = await prompts(page);
    assert.ok(first.length < 12, "not all of it is drawn at once");
    assert.equal(first.at(-1), "Prompt 12");
    const last = page.locator("#events .entry").last();
    const place = await last.evaluate(node => { node.kept = true; return node.getBoundingClientRect().top; });
    await page.evaluate(() => window.go());
    await filled(page, 12);
    assert.deepEqual(await prompts(page), all(12));
    assert.deepEqual(await last.evaluate(node => [node.kept, node.getBoundingClientRect().top]), [true, place]);
    assertNoErrors();
  });

  it("keeps the place, an open row and the end's button of a reader a little above the end", async t => {
    const {page, assertNoErrors} = await phone(t, relayWith(history(12)));
    await page.evaluate(holdFilling);
    await page.tap(OPEN);
    await page.getByText("Answer 12.").waitFor();
    await page.locator("#events .call-row").last().tap();
    await page.locator("#events .details").waitFor();
    const scroll = above => page.locator("#scroller").evaluate((node, px) => { node.scrollTop = node.scrollHeight - node.clientHeight - px; }, above);
    await scroll(0);
    await page.locator("#latest").waitFor({state: "hidden"});
    await scroll(80);
    await page.locator("#latest").waitFor();
    const row = page.locator("#events .call-row").last();
    const place = await row.evaluate(node => node.getBoundingClientRect().top);
    await page.evaluate(() => window.go());
    await filled(page, 12);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(Math.round(await row.evaluate(node => node.getBoundingClientRect().top)), Math.round(place));
    assert.equal(await page.locator("#events .details").count(), 1);
    assert.ok(await page.locator("#latest").isVisible(), "still above the end");
    assertNoErrors();
  });

  it("moves nothing under a finger", async t => {
    const {page, assertNoErrors} = await phone(t, relayWith(history(12)));
    await page.evaluate(holdFilling);
    await page.tap(OPEN);
    await page.getByText("Answer 12.").waitFor();
    const touch = (type, count) => page.locator("#scroller").evaluate((node, [name, fingers]) => {
      const event = new Event(name);
      event.touches = Array(fingers);
      node.dispatchEvent(event);
    }, [type, count]);
    await touch("touchstart", 1);
    const before = (await prompts(page)).length;
    await page.evaluate(() => window.go());
    await page.waitForTimeout(300);
    assert.equal((await prompts(page)).length, before);
    await touch("touchend", 0);
    await filled(page, 12);
    assertNoErrors();
  });

  it("puts what comes of an older call under it, though that is not drawn yet", async t => {
    const units = history(12);
    const relay = relayWith(units);
    const {page, assertNoErrors} = await phone(t, relay);
    await page.evaluate(holdFilling);
    await page.tap(OPEN);
    await page.getByText("Answer 12.").waitFor();
    assert.equal(await page.getByText("Prompt 1", {exact: true}).count(), 0);
    relay.pushEvent(ID, [{type: "task", id: "call-1-1", state: "completed", summary: "Late"}]);
    await page.locator("#events .entry.tool .under", {hasText: "completed: Late"}).waitFor();
    assert.deepEqual(await prompts(page), all(12));
    assertNoErrors();
  });

  it("draws one that was fetched ahead at once, and keeps it when its news comes", async t => {
    const relay = relayWith(history(12), {key: "approval", pending: 1});
    const {page, assertNoErrors} = await phone(t, relay);
    const asked = method => relay.calls(`agents/session.${method}`).filter(({params}) => params.id === ID);
    for (let i = 0; i < 100 && !asked("close").length; i++) await page.waitForTimeout(20);
    assert.equal(asked("close").length, 1);
    relay.pushEvent(ID, [{type: "status", text: "a note since"}]);
    const handle = relay.handleRpc, held = [];
    relay.handleRpc = (ws, msg) => { if (msg.params?.id === ID) held.push([ws, msg]); else handle(ws, msg); };
    await page.tap(OPEN);
    await page.getByText("Answer 12.").waitFor();   // Romacs has said nothing yet
    await page.locator("#events .entry").last().evaluate(node => { node.kept = true; });
    await filled(page, 12);
    assert.ok(await page.locator("#scroller").evaluate(node => node.scrollHeight - node.clientHeight - node.scrollTop) <= 2, "at the end");
    relay.handleRpc = handle;
    for (const each of held) handle(...each);
    await page.getByText("a note since").waitFor();
    assert.equal(await page.locator("#events .entry").evaluateAll(nodes => nodes.filter(node => node.kept).length), 1);
    assert.deepEqual(asked("history").slice(1).map(({params}) => [params.after, params.upto]), [[units(12), units(12) + 1]]);
    assertNoErrors();
  });

  it("opened while it is fetched ahead, waits for that and hears nothing meant for it", async t => {
    const relay = relayWith(history(12), {key: "approval", pending: 1});
    const {page, assertNoErrors} = await phone(t, relay);
    const handle = relay.handleRpc, held = [];
    relay.handleRpc = (ws, msg) => {
      if (msg.method === "agents/session.close" && msg.params.id === ID) held.push([ws, msg]); else handle(ws, msg);
    };
    relay.closeSockets();   // it is all fetched again
    for (let i = 0; i < 200 && !held.length; i++) await page.waitForTimeout(20);
    await page.tap(OPEN);
    await page.waitForSelector('body[data-view="thread"]');
    const opens = relay.calls("agents/session.open").filter(({params}) => params.id === ID).length;
    relay.pushEvent(ID, [{type: "status", text: "between the two"}]);
    await page.waitForTimeout(100);
    assert.equal(relay.calls("agents/session.open").filter(({params}) => params.id === ID).length, opens);
    relay.sessions.get(ID).revision = 0;   // each subscription counts for itself
    handle(...held.shift());
    await page.getByText("between the two").waitFor();
    relay.pushEvent(ID, [{type: "status", text: "after both"}]);
    await page.getByText("after both").waitFor();
    assert.equal(await page.getByText("between the two").count(), 1);
    assertNoErrors();
  });
});

const units = turns => history(turns).length;
