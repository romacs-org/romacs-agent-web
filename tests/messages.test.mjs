import assert from "node:assert/strict";
import test from "node:test";
import {receivedMessages, sentMessage} from "../web/messages.js";
import {toolEnded, toolRow} from "../web/rows.js";

const out = JSON.stringify({taskId: "t-1", title: "Parser", model: "opus-4", state: "completed"});

test("a send, a reply and a delegation each say what they sent and to whom", () => {
  assert.deepEqual(sentMessage("mcp__romacs__romacs_task_send", {taskId: "t-1", message: "Hold on"}, out),
    {text: "Hold on", brief: false, to: "Parser", session: "t-1", model: ""});
  assert.equal(sentMessage("romacs_task_reply", {messageId: "m", text: "Yes"}, out).text, "Yes");
  assert.deepEqual(sentMessage("romacs_delegate_task", {title: "Parser", task: "Read it all", target: {model: "x"}}, out),
    {text: "Read it all", brief: true, to: "Parser", session: "t-1", model: "opus-4"});
});

test("a message to a subagent has no session to open", () => {
  assert.deepEqual(sentMessage("SendMessage", {to: "tests", message: "Go"}, "{}"),
    {text: "Go", brief: false, to: "tests", session: null, model: ""});
});

test("calls that send nothing, or whose input is gone, are no messages", () => {
  assert.equal(sentMessage("Bash", {command: "ls"}, ""), null);
  assert.equal(sentMessage("romacs_task_send", null, out), null);
  assert.equal(sentMessage(null, null, null), null);
});

test("a Romacs tool called through a harness's own is that tool", () => {
  const wrapped = {ServerName: "romacs", ToolName: "romacs_task_send", Arguments: {taskId: "t-1", message: "Hi"}};
  assert.equal(sentMessage("call_mcp_tool", wrapped, out).to, "Parser");
  assert.equal(toolRow("call_mcp_tool", wrapped), toolRow("romacs_task_send", wrapped.Arguments));
  assert.equal(toolEnded("call_mcp_tool", {...wrapped, Arguments: JSON.stringify(wrapped.Arguments)}, null, out, "completed"),
    "◈ ✉︎ → Parser · sent");
  assert.match(toolRow("call_mcp_tool", {}), /call_mcp_tool/);
});

test("received messages name their session and how its turn ended", () => {
  const event = {type: "input", text: "envelope", time: 50, messages: [
    {kind: "child", from: {session: "c", name: "Worker"}, text: "Done", wake: {state: "completed"}},
    {kind: "external", from: {name: "Peer"}, time: 40},
  ]};
  assert.deepEqual(receivedMessages(event), [
    {from: "Worker", session: "c", state: "completed", text: "Done", time: 50},
    {from: "Peer", session: null, state: "", text: "envelope", time: 40},
  ]);
  assert.deepEqual(receivedMessages({type: "input", text: "mine"}), []);
  assert.deepEqual(receivedMessages({type: "arrival", from: "Peer", state: "external", text: "Short…", full: "Short and long", time: 9}),
    [{from: "Peer", session: null, state: "", text: "Short and long", time: 9}]);
});
