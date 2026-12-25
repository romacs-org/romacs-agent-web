import assert from "node:assert/strict";
import test from "node:test";
import {pieces} from "../web/pieces.js";

const unit = (...events) => ({events});
const prompt = unit({type: "input", text: "Go"});
const words = unit({type: "delta", text: "w".repeat(200)});
const started = (id, parent) => unit({type: "tool", state: "started", id, parent});
const ended = id => unit({type: "tool", state: "ended", id});
const sizes = (units, least) => pieces(units, least).map(piece => piece.length);

test("a history is cut into pieces of a size, the oldest first and none lost", () => {
  const units = [prompt, words, prompt, words, prompt, words, prompt, words];
  assert.deepEqual(sizes(units, 3), [4, 4]);
  assert.deepEqual(pieces(units, 3).flat(), units);
  assert.deepEqual(sizes(units, 1), [2, 2, 2, 2]);
  assert.deepEqual(sizes(units, 100), [8]);
  assert.deepEqual(pieces([], 3), [[]]);
});

test("a piece begins with a prompt or a call, never within words", () => {
  assert.deepEqual(sizes([prompt, words, words, words, words], 1), [5]);
  assert.deepEqual(sizes([prompt, words, started("a"), ended("a"), words], 1), [2, 3]);
  assert.deepEqual(sizes([prompt, unit({type: "status"}), words], 1), [3]);
});

test("words count by their length: a reply of many tokens is no piece of its own", () => {
  const token = unit({type: "delta", text: "a"});
  assert.deepEqual(sizes([prompt, words, started("a"), ended("a"), ...Array(50).fill(token)], 5), [54]);
});

test("a call is never cut from what is said of it", () => {
  // Its end, a subagent's work under it, and what its task says later.
  assert.deepEqual(sizes([prompt, started("a"), prompt, ended("a")], 1), [1, 3]);
  assert.deepEqual(sizes([prompt, started("a"), ended("a"), prompt, unit({type: "delta", parent: "a", text: "x"})], 1), [1, 4]);
  const task = unit({type: "task", state: "started", id: "a", task: "t"});
  assert.deepEqual(sizes([prompt, started("a"), task, ended("a"), prompt, unit({type: "task", state: "completed", task: "t"})], 1), [1, 5]);
});

test("a call still running is with the end, where the rest of it comes", () => {
  assert.deepEqual(sizes([prompt, started("a"), prompt, words, prompt, words], 1), [1, 5]);
  // An interrupted turn's never ends.
  assert.deepEqual(sizes([prompt, started("a"), unit({type: "done", interrupted: true}), prompt, words], 1), [1, 2, 2]);
});
