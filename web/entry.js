// What an inbox entry says, as the Romacs board says it: what a session is
// about, what it does now, and since when.

import {stateOf, kindOf} from "./list.js";
import {rowsName} from "./rows.js";
import {modelLabel} from "./models.js";

const OVER = new Set(["completed", "settled", "idle", "ended", "detached", "history"]);

export const titleOf = row => (row.title || "").trim() || "Untitled session";

// Markdown as one line of plain words.
export const plain = text => (text || "")
  .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
  .replace(/^\s*(?:#{1,6}|[-*>]|\d+\.)\s+/, "")
  .replace(/\*\*|__|`/g, "")
  .replace(/\s+/g, " ").trim();

// The tool a session runs, without its server's name.
export const activityOf = row => row.activity
  && rowsName(row.activity).replace(/^romacs_/, "").replace(/^[a-z]+(?:_[a-z]+)+$/, name => name.replaceAll("_", " "));

const ownState = row => {
  const activity = activityOf(row);
  return activity ? `${stateOf(row)[0]}: ${activity}` : stateOf(row)[0];
};

export const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

// Its state in full.
export const statusOf = (row, asking = 0) =>
  asking ? `${plural(asking, "thread needs", "threads need")} you · ${ownState(row)}` : ownState(row);

// Over or stopped to ask, what it last said; under way, what it is after;
// else what it runs on.  Why it needs you stands beside its project.
export function aboutOf(row, asking = 0) {
  const reply = plain(row.reply);
  if (asking) return statusOf(row, asking);
  if (row.key === "approval") return row.activity === "ExitPlanMode" ? "Presents its plan" : `Wants to run ${activityOf(row) || "a tool"}`;
  if (row.key === "question") return reply || "Waits for your answer";
  if (row.key === "failed") return reply || statusOf(row);
  const objective = plain(row.objective), after = objective === titleOf(row) ? "" : objective;
  return (OVER.has(row.key) && reply) || after || reply
    || [row.harness || row.provider, row.model && modelLabel(row.provider, row.model)].filter(Boolean).join(" · ") || stateOf(row)[0];
}

// Why it needs you, or what goes on now: a word or two, or nothing.
export function whyOf(row, {asking = 0, unread = false} = {}) {
  if (asking || kindOf(row) === "you") return row.key === "approval" && !asking ? "approve" : "asks you";
  if (kindOf(row) === "failed") return row.key === "unstarted" ? "never started" : "failed";
  if (unread) return "replied";
  if (row.key === "working") return activityOf(row) || "thinking";
  if (row.queued) return `${row.queued} queued`;
  return ["waiting", "queued", "limited", "watching", "ended"].includes(row.key) ? row.key : "";
}

const date = new Intl.DateTimeFormat([], {month: "short", day: "numeric"});
export function ago(t, now = Date.now() / 1000) {
  if (!t) return "";
  const s = Math.max(0, now - t);
  if (s < 60) return "now";
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  if (s < 7 * 86400) return `${Math.floor(s / 86400)}d`;
  const stamp = new Date(t * 1000);
  return Number.isNaN(stamp.getTime()) ? "" : date.format(stamp);
}

// How long its turn has run, else how long ago it last did something.
export const timeOf = (row, now) => ago((row.key === "working" && row.turn_start) || row.last_time, now);
