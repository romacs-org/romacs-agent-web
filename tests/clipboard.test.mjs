import test from "node:test";
import assert from "node:assert/strict";
import {pasteText} from "../web/clipboard.js";

function composer(readText) {
  Object.defineProperty(navigator, "clipboard", {value: {readText}, configurable: true});
  const field = {
    value: "abcd", selectionStart: 1, selectionEnd: 3, maxLength: 5,
    focus() { globalThis.document = {activeElement: this}; },
    setRangeText(text, start, end) { this.value = this.value.slice(0, start) + text + this.value.slice(end); },
    dispatchEvent(event) { this.event = event.type; },
  };
  return field;
}

test("plain text fallback replaces the selection and updates composer controls", async () => {
  const field = composer(async () => "x\r\ny");
  await pasteText(field, () => true, assert.fail);
  assert.equal(field.value, "ax\nyd");
  assert.equal(field.event, "input");
});

test("late clipboard reads cannot replace newer edits or follow navigation", async () => {
  const field = composer(async () => "x");
  const pending = pasteText(field, () => true, message => message);
  field.value = "new";
  assert.match(await pending, /changed/);
  await pasteText(field, () => false, assert.fail);
  assert.equal(field.value, "new");
});

test("a denied read, empty clipboard or oversized paste preserves selected text", async () => {
  for (const read of [async () => { throw Error(); }, async () => "", async () => "long"]) {
    const field = composer(read);
    assert.ok(await pasteText(field, () => true, message => message));
    assert.equal(field.value, "abcd");
  }
});
