import test from "node:test";
import assert from "node:assert/strict";
import {quoteMarkdown, selectedReply, insertQuote} from "../web/quote.js";

function field(value, start, end = start, maxLength = 100) {
  return {
    value, selectionStart: start, selectionEnd: end, maxLength,
    focus() { globalThis.document = {activeElement: this}; },
    setSelectionRange(a, b) { this.selectionStart = a; this.selectionEnd = b; },
    setRangeText(text, a, b) { this.value = this.value.slice(0, a) + text + this.value.slice(b); },
    dispatchEvent(event) { this.events = [...(this.events || []), event.type]; },
  };
}

test("quotes every line and drops surrounding blank lines", () => {
  assert.equal(quoteMarkdown("\n\r\none\r\n\n  two\n\n"), "> one\n>\n>   two");
  assert.equal(quoteMarkdown(" \n "), "");
});

test("inserts at the caret as its own paragraph and fires input", () => {
  const empty = field("", 0);
  assert.equal(insertQuote(empty, "> a"), "");
  assert.equal(empty.value, "> a\n\n");
  assert.deepEqual(empty.events, ["input"]);

  const middle = field("hi there", 2);
  insertQuote(middle, "> a");
  assert.equal(middle.value, "hi\n\n> a\n\n there");

  const line = field("hi\nthere", 3);
  insertQuote(line, "> a");
  assert.equal(line.value, "hi\n\n> a\n\nthere");
});

test("replaces only the composer selection and keeps the rest", () => {
  const f = field("keep DROP\nrest", 5, 9);
  insertQuote(f, "> q");
  assert.equal(f.value, "keep \n\n> q\n\nrest");
});

test("an oversized quote leaves the message untouched", () => {
  const f = field("abc", 3, 3, 6);
  assert.match(insertQuote(f, "> long"), /limit/);
  assert.equal(f.value, "abc");
  assert.equal(f.events, undefined);
});

function selection(node, text, collapsed = false) {
  return {isCollapsed: collapsed, rangeCount: 1, toString: () => text,
          getRangeAt: () => ({commonAncestorContainer: node})};
}

test("only selections inside one assistant reply under the log count", () => {
  const reply = {nodeType: 1, closest: s => s === ".entry.text > .body" ? reply : null};
  const textNode = {nodeType: 3, parentElement: reply};
  const other = {nodeType: 1, closest: () => null};
  const root = {contains: n => n === reply};
  assert.equal(selectedReply(selection(textNode, "hello"), root), "hello");
  assert.equal(selectedReply(selection(textNode, "hello", true), root), "");
  assert.equal(selectedReply(selection(other, "prompt"), root), "");
  assert.equal(selectedReply(selection(textNode, "x"), {contains: () => false}), "");
  assert.equal(selectedReply(null, root), "");
});
