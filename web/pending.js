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

export const requestChoices = request => request.choices || DEFAULT_CHOICES;

export function pendingHeadline(request) {
  if (request.kind === "plan") return "📋 Proceed with this plan?";
  if (request.kind === "question") return "◆ Asks you";
  return request.tool ? `◆ ${toolRow(request.tool.name, request.tool.input)}` : `◆ ${request.kind}`;
}

export function formatPlan(plan) {
  return typeof plan === "string" ? plan : JSON.stringify(plan, null, 2);
}

export function choiceLabel(request, choice) {
  if (request.kind === "plan") return choice.decision === "allow" ? "Proceed" : "Keep planning";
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
  return {...answers, [question.id]: {...current, options}};
}

export function setAnswerText(answers, questionId, value) {
  const current = answers?.[questionId] || {options: [], text: null};
  return {...answers, [questionId]: {...current, text: value || null}};
}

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

function questionNode(question, entry) {
  const box = el("div", "question");
  box.append(el("div", "q-text", question.text));
  const buttons = el("div", "choices");
  const optionButtons = [];
  for (const option of question.options || []) {
    const button = el("button", "choice", option.label);
    if (option.description) button.title = option.description;
    button.onclick = () => {
      if (entry.busy) return;
      entry.answers = toggleAnswerOption(entry.answers, question, option.id);
      const selected = new Set(entry.answers[question.id].options);
      for (const [id, item] of optionButtons) item.classList.toggle("on", selected.has(id));
    };
    optionButtons.push([option.id, button]);
    buttons.append(button);
  }
  box.append(buttons);
  if (question.free_text) {
    const input = el("input", "q-free");
    input.placeholder = "Your answer";
    input.oninput = () => {
      entry.answers = setAnswerText(entry.answers, question.id, input.value);
    };
    box.append(input);
  }
  return box;
}

function renderActions(entry, submit) {
  const {request, actionsNode} = entry;
  if (request.answering || entry.busy) {
    actionsNode.replaceChildren(el("span", "ask-note", "Answering…"));
    return;
  }
  const nodes = requestChoices(request).map(choice => {
    const button = el("button", `choice ${choice.decision}`, choiceLabel(request, choice));
    button.onclick = () => submit(entry, choice);
    return button;
  });
  actionsNode.replaceChildren(...nodes);
}

function mountEntry(request, submit) {
  const node = el("div", "ask");
  node.append(el("div", "ask-head", pendingHeadline(request)));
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
  for (const question of request.questions || []) node.append(questionNode(question, entry));
  renderActions(entry, submit);
  node.append(actionsNode);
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
        renderActions(entry, submit);
        setDisabled(entry.node, request.answering || entry.busy);
      }
    }
  };
}
