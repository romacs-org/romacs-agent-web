// What sessions say to each other, read out of a transcript's events: the
// messages one was sent, and those its own tool calls sent.

import {rowsName, unwrapCall} from "./rows.js";

const object = value => value && typeof value === "object" && !Array.isArray(value) ? value : {};
const words = (...values) => values.find(value => typeof value === "string" && value.trim())?.trim() || "";

function parsed(output) {
  try { return object(JSON.parse(output)); } catch { return {}; }
}

// Where each tool that writes to another session keeps its words.
const SENDS = {
  romacs_task_send: input => words(input.message, input.text),
  romacs_task_reply: input => words(input.text, input.message),
  romacs_delegate_task: input => words(input.task, input.prompt),
  SendMessage: input => words(input.message, input.content),
  "Message subagent": input => words(input.message, input.prompt, input.text),
};

// The message a call sent, {to, session, text, brief, model}, or null.  SESSION
// is the receiver's id when the call names one; BRIEF marks a delegated task.
export function sentMessage(name, input, output) {
  const call = unwrapCall(name, input), tool = rowsName(call.name);
  if (!Object.hasOwn(SENDS, tool)) return null;
  const asked = object(call.input), told = parsed(output), text = SENDS[tool](asked);
  if (!text) return null;
  const brief = tool === "romacs_delegate_task";
  return {
    text, brief,
    to: words(told.title, asked.title, asked.recipient_title, asked.to, asked.recipient) || "a session",
    session: words(told.taskId, asked.taskId) || null,
    model: brief ? words(told.model, object(asked.target).model) : "",
  };
}

// The messages an `input', `incoming' or `arrival' event brings, each
// {from, session, state, text, time}; none when the words are the user's.
export function receivedMessages(event) {
  if (event.type === "arrival") {
    return [{from: event.from || "a session", session: null, state: stateWord(event.state), text: words(event.full, event.text), time: event.time}];
  }
  return (event.messages || []).map(message => ({
    from: message.from?.name || "a session", session: message.from?.session || null,
    state: stateWord(message.wake?.state), text: words(message.text, event.text), time: message.time || event.time,
  }));
}

// How a message came is no state of its sender's.
const stateWord = state => state && !["external", "child"].includes(state) ? state : "";
