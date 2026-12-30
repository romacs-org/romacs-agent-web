import assert from "node:assert/strict";
import test from "node:test";
import {isUnread, markRead, markUnread, pruneSeen} from "../web/seen.js";

const row = fields => ({id: "s", key: "completed", done_seq: 9, seen_seq: 4, ...fields});

test("a turn over since Romacs or this device showed the session is unread", () => {
  assert.equal(isUnread(row()), true);
  assert.equal(isUnread(row({seen_seq: 9})), false);
  assert.equal(isUnread(row({seen_seq: null})), false, "unknown is not news");
  assert.equal(isUnread(row({parent: "p"})), false, "a worker reports to its parent");
  assert.equal(isUnread(row({key: "settled"})), false);
});

test("a session under way is no news until it stops, unless marked", () => {
  assert.equal(isUnread(row({id: "busy", key: "waiting"})), false);
  assert.equal(isUnread(row({id: "busy", key: "failed"})), true);
  markRead(row({id: "busy", key: "working"}));
  assert.equal(isUnread(row({id: "busy"})), false);
});

test("reading it here lasts until its next turn ends", () => {
  markRead(row());
  assert.equal(isUnread(row()), false);
  assert.equal(isUnread(row({done_seq: 12})), true);
});

test("reading part of what ended leaves the rest unread", () => {
  assert.equal(markRead(row({id: "part"}), 6), true);
  assert.equal(markRead(row({id: "part"}), 6), false);
  assert.equal(isUnread(row({id: "part"})), true);
  assert.equal(markRead(row({id: "part"}), 20), true);
  assert.equal(isUnread(row({id: "part"})), false);
});

test("one marked unread stays so until it is read", () => {
  markUnread(row({seen_seq: 9}));
  assert.equal(isUnread(row({seen_seq: 9})), true);
  markRead(row({seen_seq: 9}));
  assert.equal(isUnread(row({seen_seq: 9})), false);
});

test("marks outlast any number of others, until Romacs has caught up", () => {
  for (let i = 0; i < 2000; i++) markRead(row({id: "n" + i}));
  const rows = [row({id: "n0"}), row({id: "n1", seen_seq: 9})];
  pruneSeen(new Map(rows.map(r => [r.id, r])));
  assert.equal(isUnread(rows[0]), false);
  assert.equal(isUnread(row({id: "n1"})), true, "its mark is gone with the need for it");
});
