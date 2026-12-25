import assert from "node:assert/strict";
import test from "node:test";
import {
  buildAnswerPayload,
  choiceLabel,
  createAnswers,
  formatPlan,
  isAnswered,
  pendingHeadline,
  requestChoices,
  setAnswerText,
  toggleAnswerOption,
} from "../web/pending.js";

test("pure headline, plan formatting, and choice labels match protocol semantics", () => {
  assert.equal(pendingHeadline({kind: "plan"}), "📋 Proceed with this plan?");
  assert.equal(pendingHeadline({kind: "question"}), "◆ Asks you");
  assert.equal(pendingHeadline({kind: "question", questions: [{text: "Which name?"}]}), "◆ Which name?");
  assert.equal(pendingHeadline({kind: "question", questions: [{}, {}]}), "◆ Asks you 2 questions");
  assert.match(pendingHeadline({kind: "approval", tool: {name: "Bash", input: {command: "ls"}}}), /^◆ .*ls/);
  assert.equal(pendingHeadline({kind: "custom"}), "◆ custom");

  assert.equal(formatPlan("Step 1"), "Step 1");
  assert.equal(formatPlan({steps: [1]}), '{\n  "steps": [\n    1\n  ]\n}');

  assert.deepEqual(requestChoices({}), [{decision: "allow"}, {decision: "deny"}]);
  assert.deepEqual(requestChoices({kind: "question", choices: []}), [{decision: "allow"}]);
  assert.equal(choiceLabel({kind: "question"}, {decision: "allow"}), "Send");
  assert.equal(choiceLabel({kind: "plan"}, {decision: "allow"}), "Proceed");
  assert.equal(choiceLabel({kind: "plan"}, {decision: "deny"}), "Keep planning");
  assert.equal(choiceLabel({kind: "approval"}, {decision: "allow"}), "Allow");
  assert.equal(choiceLabel({kind: "approval"}, {decision: "allow", scope: "turn"}), "Allow for this turn");
  assert.equal(choiceLabel({kind: "approval"}, {decision: "allow", scope: "session"}), "Allow for session");
  assert.equal(choiceLabel({kind: "approval"}, {decision: "deny", scope: "turn"}), "Deny");
  assert.equal(choiceLabel({kind: "approval"}, {decision: "deny", scope: "session"}), "Deny for session");
  assert.equal(choiceLabel({kind: "approval"}, {decision: "defer", scope: "later"}), "defer later");
});

test("pure answer transitions isolate updates and preserve single vs multi-select semantics", () => {
  assert.equal(createAnswers(undefined), null);
  assert.deepEqual(createAnswers([]), {});

  const q1 = {id: "mode", select: "one"};
  const q2 = {id: "tags", select: "many"};
  const initial = createAnswers([q1, q2]);
  assert.deepEqual(initial, {mode: {options: [], text: null}, tags: {options: [], text: null}});

  const s1 = toggleAnswerOption(initial, q1, "fast");
  const s2 = toggleAnswerOption(s1, q1, "fast");
  const s3 = toggleAnswerOption(s2, q1, "safe");
  assert.deepEqual(initial.mode.options, []);
  assert.deepEqual(s1.mode.options, ["fast"]);
  assert.deepEqual(s2.mode.options, ["fast"]);
  assert.deepEqual(s3.mode.options, ["safe"]);

  const m1 = toggleAnswerOption(s3, q2, "a");
  const m2 = toggleAnswerOption(m1, q2, "b");
  const m3 = toggleAnswerOption(m2, q2, "a");
  assert.deepEqual(m2.tags.options, ["a", "b"]);
  assert.deepEqual(m3.tags.options, ["b"]);

  // Romacs refuses two answers to a question of one choice.
  const t1 = setAnswerText(m3, q1, " custom note ");
  assert.deepEqual(t1.mode, {options: [], text: "custom note"});
  assert.deepEqual(setAnswerText(t1, q1, "  ").mode, {options: [], text: null});
  assert.deepEqual(toggleAnswerOption(t1, q1, "fast").mode, {options: ["fast"], text: null});
  assert.deepEqual(setAnswerText(m3, q2, "c").tags, {options: ["b"], text: "c"});
  assert.equal(isAnswered([q1, q2], t1), true);
  assert.equal(isAnswered([q1, q2], initial), false);
  assert.equal(isAnswered(undefined, null), true);
  assert.deepEqual(m3.mode.text, null);
});

test("buildAnswerPayload preserves handle identity and omits absent optional fields", () => {
  const handle = {id: "req-1", token: "opaque"};
  assert.deepEqual(
    buildAnswerPayload("sess-1", {handle}, {decision: "allow"}, null),
    {id: "sess-1", handle, decision: "allow"},
  );
  const answers = {q1: {options: ["a"], text: "hi"}};
  assert.deepEqual(
    buildAnswerPayload("sess-1", {handle}, {decision: "allow", scope: "session"}, answers),
    {id: "sess-1", handle, decision: "allow", scope: "session", answers},
  );
});
