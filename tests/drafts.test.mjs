import assert from "node:assert/strict";
import test from "node:test";

// A Storage stand-in.  FAIL "set" throws on writes, as a full quota does;
// "all" throws on every call, as blocked storage does.
const backing = new Map();
let fail = "";
const guard = (fn, set) => (...args) => {
  if (fail === "all" || (set && fail === "set")) throw Error("storage failed");
  return fn(...args);
};
Object.defineProperty(globalThis, "localStorage", {configurable: true, value: {
  getItem: guard(key => backing.has(key) ? backing.get(key) : null),
  setItem: guard((key, value) => { backing.set(key, String(value)); }, true),
  removeItem: guard(key => { backing.delete(key); }),
}});

// Each import is a fresh page: memory is lost, storage is kept.
let page = 0;
const reload = () => import(`../web/drafts.js?page=${++page}`);

test("drafts are per conversation, separate from the new chat, and survive a refresh", async () => {
  backing.clear();
  let drafts = await reload();
  assert.equal(drafts.readDraft("a"), "");
  drafts.writeDraft("a", "for a");
  drafts.writeDraft("b", "for b");
  drafts.writeDraft(null, "new chat");
  drafts = await reload();
  assert.equal(drafts.readDraft("a"), "for a");
  assert.equal(drafts.readDraft("b"), "for b");
  assert.equal(drafts.readDraft(null), "new chat");
  drafts.writeDraft("a", "");
  assert.equal((await reload()).readDraft("a"), "");
});

test("an id cannot collide with the new chat's draft", async () => {
  backing.clear();
  const drafts = await reload();
  drafts.writeDraft("new", "session called new");
  drafts.writeDraft(null, "new chat");
  assert.equal(drafts.readDraft("new"), "session called new");
  assert.equal(drafts.readDraft(null), "new chat");
});

test("a send clears only the text that went, keeping newer edits", async () => {
  backing.clear();
  let drafts = await reload();
  drafts.writeDraft("a", "hello");
  drafts.writeDraft("a", "hello, more");
  drafts.clearDraft("a", "hello");
  assert.equal(drafts.readDraft("a"), "hello, more");
  drafts.clearDraft("a", "hello, more");
  assert.equal(drafts.readDraft("a"), "");
  drafts.writeDraft(null, "start");
  drafts.clearDraft(null, "start");
  drafts = await reload();
  assert.equal(drafts.readDraft(null), "");
});

test("the new chat keeps its project and model choice past a send", async () => {
  backing.clear();
  let drafts = await reload();
  const choice = {cwd: "/home/alice/p", provider: "claude", model: "opus", effort: "high"};
  drafts.writeChoice(choice);
  drafts.writeDraft(null, "go");
  drafts.clearDraft(null, "go");
  drafts = await reload();
  assert.deepEqual(drafts.readChoice(), choice);
  backing.set("romacs-draft-choice", "{not json");
  assert.equal((await reload()).readChoice(), null);
});

test("a full quota keeps the draft in memory and drops the stale stored one", async () => {
  backing.clear();
  const drafts = await reload();
  drafts.writeDraft("a", "old");
  fail = "set";
  try {
    assert.equal(drafts.writeDraft("a", "newer"), false);
    assert.equal(drafts.readDraft("a"), "newer");
  } finally {
    fail = "";
  }
  assert.equal((await reload()).readDraft("a"), "");
});

test("blocked storage still keeps drafts for the page", async () => {
  backing.clear();
  fail = "all";
  try {
    const drafts = await reload();
    assert.equal(drafts.readDraft("a"), "");
    assert.equal(drafts.writeDraft("a", "kept"), false);
    assert.equal(drafts.readDraft("a"), "kept");
    drafts.writeChoice({cwd: "/p"});
    assert.deepEqual(drafts.readChoice(), {cwd: "/p"});
    drafts.clearDraft("a", "kept");
    assert.equal(drafts.readDraft("a"), "");
  } finally {
    fail = "";
  }
});

test("a late send cannot delete a newer draft from another tab", async () => {
  backing.clear();
  const first = await reload(), second = await reload();
  first.writeDraft("a", "sending");
  second.writeDraft("a", "next");
  first.clearDraft("a", "sending");
  assert.equal((await reload()).readDraft("a"), "next");
});

test("selected skills survive reload and disappear on edit or send", async () => {
  backing.clear();
  let drafts = await reload();
  drafts.writeDraft("a", "$-tool ", ["$-tool"]);
  drafts = await reload();
  const skills = drafts.draftSkills("a", "$-tool ");
  drafts.writeDraft("a", "$-tool, $3d", [...skills, "$3d"]);
  assert.deepEqual(drafts.draftSkills("a", "$-tool, $3d"), ["$-tool", "$3d"]);
  drafts.writeDraft("a", "$3d", drafts.retainedSkills(["$-tool", "$3d"], "$3d"));
  assert.deepEqual(drafts.draftSkills("a", "$-tool $3d"), ["$3d"]);
  drafts.clearDraft("a", "$3d");
  assert.deepEqual(drafts.draftSkills("a", "$3d"), []);
});
