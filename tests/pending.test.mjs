import assert from "node:assert/strict";
import test from "node:test";
import {
  buildAnswerPayload,
  choiceLabel,
  createAnswers,
  formatPlan,
  pendingHeadline,
  pendingView,
  requestChoices,
  setAnswerText,
  toggleAnswerOption,
} from "../web/pending.js";

class FakeElement {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.className = "";
    this.textContent = "";
    this.type = "";
    this.title = "";
    this.placeholder = "";
    this.value = "";
    this.disabled = false;
    this.children = [];
    this.parentNode = null;
    this.classList = {
      toggle: (name, force) => {
        const set = new Set(this.className.split(/\s+/).filter(Boolean));
        if (force === undefined ? !set.has(name) : force) set.add(name);
        else set.delete(name);
        this.className = [...set].join(" ");
      },
      contains: name => this.className.split(/\s+/).includes(name),
    };
  }

  get firstChild() { return this.children[0] || null; }

  get nextSibling() {
    if (!this.parentNode) return null;
    const index = this.parentNode.children.indexOf(this);
    return index >= 0 ? this.parentNode.children[index + 1] || null : null;
  }

  append(...nodes) {
    for (const node of nodes) this.insertBefore(node, null);
  }

  insertBefore(node, ref) {
    if (node.parentNode) node.remove();
    const index = ref ? this.children.indexOf(ref) : -1;
    if (index >= 0) this.children.splice(index, 0, node);
    else this.children.push(node);
    node.parentNode = this;
    return node;
  }

  replaceChildren(...nodes) {
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    this.append(...nodes);
  }

  remove() {
    if (!this.parentNode) return;
    const list = this.parentNode.children;
    const index = list.indexOf(this);
    if (index >= 0) list.splice(index, 1);
    this.parentNode = null;
  }

  querySelectorAll(selector) {
    const out = [];
    const wantTag = selector.startsWith(".") ? null : selector.toUpperCase();
    const wantClass = selector.startsWith(".") ? selector.slice(1) : null;
    const walk = node => {
      for (const child of node.children) {
        if ((wantTag && child.tagName === wantTag) || (wantClass && child.classList.contains(wantClass))) {
          out.push(child);
        }
        walk(child);
      }
    };
    walk(this);
    return out;
  }
}

function withFakeDom(fn) {
  const previous = globalThis.document;
  globalThis.document = {createElement: tag => new FakeElement(tag)};
  const root = new FakeElement("div");
  return Promise.resolve().then(() => fn(root)).finally(() => {
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  });
}

test("pure headline, plan formatting, and choice labels match protocol semantics", () => {
  assert.equal(pendingHeadline({kind: "plan"}), "📋 Proceed with this plan?");
  assert.equal(pendingHeadline({kind: "question"}), "⚠ Asks you");
  assert.match(pendingHeadline({kind: "approval", tool: {name: "Bash", input: {command: "ls"}}}), /^⚠ .*ls/);
  assert.equal(pendingHeadline({kind: "custom"}), "⚠ custom");

  assert.equal(formatPlan("Step 1"), "Step 1");
  assert.equal(formatPlan({steps: [1]}), '{\n  "steps": [\n    1\n  ]\n}');

  assert.deepEqual(requestChoices({}), [{decision: "allow"}, {decision: "deny"}]);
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

  const t1 = setAnswerText(m3, "mode", "custom note");
  const t2 = setAnswerText(t1, "mode", "");
  assert.deepEqual(t1.mode, {options: ["safe"], text: "custom note"});
  assert.deepEqual(t2.mode, {options: ["safe"], text: null});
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

function deferredHandler() {
  const calls = [], gates = [];
  const onAnswer = (sessionId, request, choice, answers) => {
    const deferred = Promise.withResolvers();
    calls.push({sessionId, request, choice, answers});
    gates.push(deferred);
    return deferred.promise;
  };
  return {calls, gates, onAnswer};
}

test("pendingView isolates entered answers and busy state across unrelated updates and retries", () => withFakeDom(async root => {
  const {calls, gates, onAnswer} = deferredHandler();
  const render = pendingView(root, onAnswer);
  const qReq = {
    handle: {id: "q-1"}, kind: "question",
    questions: [{id: "fmt", text: "Format", select: "many", options: [{id: "wav", label: "WAV"}, {id: "flac", label: "FLAC"}], free_text: true}],
  };
  const aReq = {handle: {id: "a-1"}, kind: "approval", tool: {name: "Bash", input: {command: "ls"}}};
  const extraReq = {handle: {id: "a-2"}, kind: "approval", tool: {name: "Read", input: {file_path: "a"}}};
  const session = {id: "sess-1"};
  render(session, [qReq, aReq]);
  const [qNode, aNode] = root.children;

  const qOptions = qNode.querySelectorAll(".question")[0].querySelectorAll("button");
  qOptions[0].onclick();
  qOptions[1].onclick();
  const input = qNode.querySelectorAll(".q-free")[0];
  input.value = "24-bit";
  input.oninput();
  aNode.querySelectorAll(".allow")[0].onclick();
  assert.equal(aNode.querySelectorAll("button").every(b => b.disabled), true);

  render(session, [qReq, aReq, extraReq]);
  assert.equal(root.children[0], qNode);
  assert.equal(root.children[1], aNode);
  render(session, [qReq, aReq, {...extraReq, answering: true}]);
  assert.equal(root.children[2].querySelectorAll(".ask-note")[0].textContent, "Answering…");
  render(session, [qReq, aReq]);

  assert.equal(qOptions[0].classList.contains("on"), true);
  assert.equal(qOptions[1].classList.contains("on"), true);
  assert.equal(input.value, "24-bit");
  assert.equal(aNode.querySelectorAll("button").every(b => b.disabled), true);

  gates[0].resolve(false);
  await Promise.resolve();
  assert.equal(aNode.querySelectorAll("button").every(b => !b.disabled), true);

  qNode.querySelectorAll(".allow")[0].onclick();
  assert.deepEqual(calls[1].answers, {fmt: {options: ["wav", "flac"], text: "24-bit"}});
  gates[1].resolve(true);
  await Promise.resolve();
  assert.equal(qNode.querySelectorAll("button").every(b => b.disabled), true);
}));

test("pendingView discards state on session switch and ignores stale RPC failures", () => withFakeDom(async root => {
  const {gates, onAnswer} = deferredHandler();
  const render = pendingView(root, onAnswer);
  const req = {
    handle: {id: "same-id"}, kind: "question",
    questions: [{id: "q", text: "Pick", options: [{id: "x", label: "X"}], free_text: true}],
  };

  render({id: "sess-a"}, [req]);
  const oldNode = root.children[0];
  oldNode.querySelectorAll(".question")[0].querySelectorAll("button")[0].onclick();
  oldNode.querySelectorAll(".q-free")[0].value = "stale";
  oldNode.querySelectorAll(".q-free")[0].oninput();
  oldNode.querySelectorAll(".allow")[0].onclick();
  assert.equal(oldNode.querySelectorAll(".allow")[0].disabled, true);

  render({id: "sess-b"}, [req]);
  const newNode = root.children[0];
  assert.notEqual(newNode, oldNode);
  assert.equal(newNode.querySelectorAll(".on").length, 0);
  assert.equal(newNode.querySelectorAll(".q-free")[0].value, "");
  assert.equal(newNode.querySelectorAll(".allow")[0].disabled, false);

  newNode.querySelectorAll(".allow")[0].onclick();
  assert.equal(newNode.querySelectorAll(".allow")[0].disabled, true);
  gates[0].reject(new Error("late failure"));
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(newNode.querySelectorAll(".allow")[0].disabled, true);

  gates[1].resolve(false);
  await Promise.resolve();
  assert.equal(newNode.querySelectorAll(".allow")[0].disabled, false);
}));
