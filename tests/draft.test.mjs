import assert from "node:assert/strict";
import test from "node:test";
import {matchProjects} from "../web/draft.js";

const projects = [
  {cwd: "/home/alice/old", last_time: 1},
  {cwd: "/home/alice/new", last_time: 3},
  {cwd: "/home/alice/pinned", last_time: 2},
];

test("projects sort pinned first, then newest", () => {
  const pinned = project => project.cwd.endsWith("pinned");
  assert.deepEqual(matchProjects(projects, "", pinned).map(p => p.cwd),
    ["/home/alice/pinned", "/home/alice/new", "/home/alice/old"]);
});

test("a query matches the path as shown, case-folded", () => {
  assert.deepEqual(matchProjects(projects, " NEW ").map(p => p.cwd), ["/home/alice/new"]);
  assert.deepEqual(matchProjects(projects, "~/ol").map(p => p.cwd), ["/home/alice/old"]);
  assert.deepEqual(matchProjects(projects, "nothing"), []);
});
