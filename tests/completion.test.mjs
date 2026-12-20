import assert from "node:assert/strict";
import test from "node:test";
import {completionParams, completionToken} from "../web/completion.js";

const token = (text, after = "") => completionToken(text + after, text.length);

test("only whole words ending at the caret trigger completion", () => {
  for (const text of ["", "me@mail", "foo/", " /help", "x /help", "/a/b", "$-tool", "$.tool", "$:tool", "#a.b", "##"]) {
    assert.equal(token(text), null, text);
  }
  assert.equal(token("@file", ".js"), null);
  for (const word of ["$", "$3", "$3d-art", "$_tool:v2.0-a", "#", "#issue_2", "@", "@lib/foo.js"]) {
    assert.deepEqual(token("😀 " + word, "\nnext"), {
      start: 3, end: 3 + word.length, params: {trigger: word[0], query: word.slice(1)},
    });
  }
});

test("512 character limit counts code points, without accepting a suffix", () => {
  assert.ok(token("@" + "😀".repeat(511)));
  assert.equal(token("@" + "😀".repeat(512)), null);
  assert.equal(token("a".repeat(1024) + "@x"), null);
});

test("slash facts describe surrounding text without sending it", () => {
  const scope = {id: "a", pickers: ["model"], hasNativeImages: false, appendsText: true};
  assert.deepEqual(completionParams(scope, token(" \n/m", " \n")), {
    ...scope, trigger: "/", query: "m", lineStart: true, atStart: true, atEnd: true, hasDirective: false,
  });
  for (const before of ["/contact secret", "/settle  \t"]) {
    assert.deepEqual(token(before + "\n/", "\nmore").params, {
      trigger: "/", query: "", lineStart: true, atStart: false, atEnd: false, hasDirective: true,
    });
  }
  assert.equal(token("see /settle\n/settled\n/").params.hasDirective, false);
});

test("discovery sends only target and token", () => {
  for (const target of [{cwd: "/work", provider: "local"}, {id: "a"}]) {
    const scope = {...target, pickers: [], hasNativeImages: true, appendsText: false};
    assert.deepEqual(completionParams(scope, token("private @src")), {...target, trigger: "@", query: "src"});
  }
});
