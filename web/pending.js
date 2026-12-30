import {el} from "./dom.js";
import {toolRow} from "./rows.js";

const DEFAULT_CHOICES = [{decision: "allow"}, {decision: "deny"}];

const CHOICE_WORDS = {
  "allow once": "Allow",
  "allow turn": "Allow for this turn",
  "allow session": "Allow for session",
  "deny once": "Deny",
  "deny turn": "Deny",
  "deny session": "Deny for session",
};

// A question comes with no choices: its answer is what you send.
export const requestChoices = request =>
  request.kind === "question" ? [{decision: "allow"}] : request.choices || DEFAULT_CHOICES;

export function pendingHeadline(request) {
  if (request.kind === "plan") return "📋 Proceed with this plan?";
  if (request.kind === "question") {
    const {length: n = 0, 0: only} = request.questions || [];
    return n > 1 ? `◆ Asks you ${n} questions` : `◆ ${only?.text || "Asks you"}`;
  }
  return request.tool ? `◆ ${toolRow(request.tool.name, request.tool.input)}` : `◆ ${request.kind}`;
}

export function formatPlan(plan) {
  return typeof plan === "string" ? plan : JSON.stringify(plan, null, 2);
}

export function choiceLabel(request, choice) {
  if (request.kind === "plan") return choice.decision === "allow" ? "Proceed" : "Keep planning";
  if (request.kind === "question") return "Send";
  const key = `${choice.decision} ${choice.scope || "once"}`;
  return CHOICE_WORDS[key] || key;
}

export function createAnswers(questions) {
  if (!questions) return null;
  return Object.fromEntries(questions.map(q => [q.id, {options: [], text: null}]));
}

export function toggleAnswerOption(answers, question, optionId) {
  const current = answers?.[question.id] || {options: [], text: null};
  const options = question.select === "many"
    ? (current.options.includes(optionId)
      ? current.options.filter(id => id !== optionId)
      : [...current.options, optionId])
    : [optionId];
  return {...answers, [question.id]: {options, text: question.select === "many" ? current.text : null}};
}

// Your own words: the one answer to a question that takes one, else one more.
export function setAnswerText(answers, question, value) {
  const current = answers?.[question.id] || {options: [], text: null};
  const text = value.trim() || null;
  return {...answers, [question.id]: {options: text && question.select !== "many" ? [] : current.options, text}};
}

const unanswered = (questions, answers) => (questions || []).filter(({id}) =>
  !answers[id].options.length && !answers[id].text).length;
export const isAnswered = (questions, answers) => !unanswered(questions, answers);

// One question of one choice: picking it is the answer, as in Romacs.
const answersAtOnce = questions => questions.length === 1 && questions[0].select !== "many";

export function buildAnswerPayload(sessionId, request, choice, answers) {
  return {
    id: sessionId,
    handle: request.handle,
    decision: choice.decision,
    ...(choice.scope ? {scope: choice.scope} : {}),
    ...(answers ? {answers} : {}),
  };
}

function setDisabled(node, disabled) {
  for (const button of node.querySelectorAll("button, input")) button.disabled = disabled;
}

const MARKS = {one: ["○", "●"], many: ["☐", "☑"]};

function questionNode(question, entry, submit) {
  const box = el("div", "question");
  if (entry.request.questions.length > 1) {   // one alone is the card's headline
    const text = el("div", "q-text");
    if (question.header) text.append(el("span", "q-header", `${question.header} · `));
    text.append(question.text);
    box.append(text);
  }
  const marks = MARKS[question.select === "many" ? "many" : "one"], atOnce = answersAtOnce(entry.request.questions);
  const options = (question.options || []).map(option => {
    const button = el("button", "option");
    const words = el("span", null, option.label);
    if (option.description) words.append(el("small", null, option.description));
    const mark = el("span", "mark");
    if (atOnce) {
      button.append(words);
      button.insertAdjacentHTML("beforeend", '<svg class="go" aria-hidden="true"><use href="#i-up"/></svg>');
    } else button.append(mark, words);
    button.onclick = () => {
      if (entry.busy) return;
      entry.answers = toggleAnswerOption(entry.answers, question, option.id);
      changed();
      if (atOnce) submit(entry, {decision: "allow"});
    };
    box.append(button);
    return {id: option.id, button, mark};
  });
  const input = question.free_text ? el("input", "q-free") : null;
  if (input) {
    input.placeholder = options.length ? "Other…" : "Your answer";
    input.setAttribute("aria-label", `${input.placeholder} ${question.text}`);
    input.oninput = () => {
      entry.answers = setAnswerText(entry.answers, question, input.value);
      changed();
    };
    input.onkeydown = event => {
      if (event.key !== "Enter" || event.isComposing) return;
      event.preventDefault();   // the page's form is the composer's: it would send the draft
      if (isAnswered(entry.request.questions, entry.answers)) submit(entry, {decision: "allow"});
    };
    const own = el("div", "q-own");
    own.append(input);
    if (atOnce) own.append(entry.actionsNode);
    box.append(own);
  }
  function changed() {
    const answer = entry.answers[question.id];
    for (const {id, button, mark} of options) {
      const picked = answer.options.includes(id);
      button.setAttribute("aria-pressed", String(picked));
      mark.textContent = marks[+picked];
    }
    if (input && !answer.text && input.value.trim()) input.value = "";
    renderActions(entry, submit);
  }
  return {box, changed};
}

function renderActions(entry, submit) {
  const {request, actionsNode} = entry;
  if (request.answering || entry.busy) {
    actionsNode.replaceChildren(el("span", "ask-note", "Answering…"));
    return;
  }
  // Nothing to send where every answer is a tap.
  const {questions} = request;
  if (questions && answersAtOnce(questions) && !questions[0].free_text) return actionsNode.replaceChildren();
  const nodes = requestChoices(request).map(choice => {
    const left = unanswered(questions, entry.answers);
    const button = el("button", `choice ${choice.decision}`, choiceLabel(request, choice) + (left ? ` · ${left} left` : ""));
    button.disabled = !!left;
    button.onclick = () => submit(entry, choice);
    return button;
  });
  actionsNode.replaceChildren(...nodes);
}

function mountEntry(request, submit) {
  const node = el("div", "ask");
  node.dataset.kind = request.kind;
  const [mark, ...words] = pendingHeadline(request).split(" ");
  const head = el("div", "ask-head");
  head.append(el("span", "ask-mark", `${mark} `), el("span", null, words.join(" ")));
  node.append(head);
  if (request.tool?.reason) node.append(el("div", "ask-reason", request.tool.reason));
  if (request.plan) node.append(el("pre", "ask-plan", formatPlan(request.plan)));
  const actionsNode = el("div", "choices");
  const entry = {
    id: request.handle.id,
    request,
    answers: createAnswers(request.questions),
    busy: false,
    node,
    actionsNode,
  };
  const questions = (request.questions || []).map(question => questionNode(question, entry, submit));
  node.append(...questions.map(({box}) => box));
  if (!actionsNode.parentNode) node.append(actionsNode);
  for (const {changed} of questions) changed();
  renderActions(entry, submit);
  if (request.answering) setDisabled(node, true);
  return entry;
}

// Session owns insertion order. An answering notification keeps the original
// handle object, whereas a newly issued request must start with empty answers.
export function pendingView(root, onAnswer) {
  const entries = new Map();

  async function submit(entry, choice) {
    if (entry.busy || entry.request.answering) return;
    entry.busy = true;
    setDisabled(entry.node, true);
    renderActions(entry, submit);
    const ok = await onAnswer(entry.sessionId, entry.request, choice, entry.answers);
    if (!ok && entries.get(entry.id) === entry && !entry.request.answering) {
      entry.busy = false;
      setDisabled(entry.node, false);
      renderActions(entry, submit);
    }
  }

  return function render(session) {
    for (const [id, entry] of entries) {
      if (session?.pending.get(id)?.handle !== entry.request.handle) {
        entry.node.remove();
        entries.delete(id);
      }
    }
    if (!session) return;
    let cursor = root.firstChild;
    for (const [id, request] of session.pending) {
      let entry = entries.get(id);
      if (!entry) {
        entry = mountEntry(request, submit);
        entry.sessionId = session.id;
        entries.set(id, entry);
        root.insertBefore(entry.node, cursor);
      } else {
        cursor = entry.node.nextSibling;
        if (entry.request === request) continue;
        entry.request = request;
        setDisabled(entry.node, request.answering || entry.busy);
        renderActions(entry, submit);
      }
    }
  };
}
