// What breaks an inbox and a transcript: every state, titles too long, too
// short and in other scripts, and sessions that write to each other.

const now = () => Math.floor(Date.now() / 1000);
const HOUR = 3600, DAY = 24 * HOUR;

export function createGalleryFixture() {
  const time = now();
  const row = (id, fields) => ({
    id, title: id, cwd: "/home/alice/web/server", harness: "claude", provider: "claude", model: "sonnet-4", effort: "medium",
    parent: null, activity: null, objective: null, reply: null, turn_start: null, queued: 0,
    done_seq: 1, seen_seq: 1, last_time: time - 60, workers: {seq: 1, running: []}, ...fields,
  });
  const said = (...events) => [{seq: 1, events: [{type: "input", text: "Begin", time: time - HOUR}, ...events]}];
  const plain = said({type: "delta", text: "All done."}, {type: "message-end"}, {type: "done", duration: 12, time: time - 60});
  const sent = {taskId: "worker", title: "Check the parser", model: "opus-4", state: "running"};
  const talk = [
    {seq: 1, events: [{type: "input", text: "Fix the parser, and have someone check it", time: time - HOUR}]},
    {seq: 2, events: [
      {type: "delta", text: "I will hand the check to a worker."}, {type: "message-end"},
      {type: "tool", id: "t1", state: "started", name: "mcp__romacs__romacs_delegate_task",
        input: {title: "Check the parser", task: "Read `parser.js`.\n\nFind what breaks on:\n- empty input\n- nested quotes\n- 100% wide lines\n\nReport in one line each.", target: {model: "opus-4"}}},
      {type: "tool", id: "t1", state: "completed", name: null, input: null, output: JSON.stringify(sent), time: time - HOUR + 9},
      {type: "tool", id: "t2", state: "started", name: "Bash", input: {command: "npm test"}},
      {type: "tool", id: "t2", state: "completed", name: null, input: null, output: "one\ntwo\n"},
      {type: "done", duration: 94, time: time - HOUR + 94}]},
    {seq: 3, events: [{type: "input", text: "<envelope>", time: time - 1800, messages: [
      {id: "m1", kind: "child", from: {session: "worker", name: "Check the parser"}, text: "Empty input breaks it.", wake: {state: "completed", chars: 22}}]}]},
    {seq: 4, events: [
      {type: "tool", id: "t3", state: "started", name: "call_mcp_tool",
        input: {ServerName: "romacs", ToolName: "romacs_task_send", Arguments: {taskId: "worker", message: "Fixed. Look again?"}}},
      {type: "tool", id: "t3", state: "completed", name: null, input: null, output: JSON.stringify(sent), time: time - 1700},
      {type: "done", duration: 8, time: time - 1700}]},
    {seq: 5, events: [{type: "input", text: "<envelope>", time: time - 900, messages: [
      {id: "m2", kind: "external", from: {session: "gone", name: "Release notes"}, text: "One\nTwo\nThree\nFour\nFive\nSix", sent: true}]}]},
    {seq: 6, events: [{type: "arrival", from: "Check the parser", state: "failed", text: "Out of tokens.", time: time - 600}]},
    {seq: 7, events: [{type: "delta", text: "The parser handles all three now."}, {type: "message-end"}, {type: "done", duration: 40, time: time - 90}]},
  ];
  const sessions = [
    {row: row("talk", {title: "Fix the parser", key: "completed", done_seq: 7, reply: "The parser handles **all three** now."}), units: talk},
    {row: row("worker", {title: "Check the parser", parent: "talk", key: "completed", reply: "Out of tokens."}), units: plain},
    {row: row("approval", {title: "Deploy the site", key: "approval", activity: "Bash"}), units: plain},
    {row: row("question", {title: "Name the release", key: "question", done_seq: 3}), units: plain},
    {row: row("failed", {title: "Build for macOS", key: "failed", reply: "The linker ran out of memory."}), units: plain},
    {row: row("unstarted", {title: "Never began", key: "unstarted"}), units: plain},
    {row: row("working", {title: "Rewrite the cache", key: "working", turn_start: time - 600, activity: "mcp__romacs__romacs_task_read", objective: "Make a cold start read 1% of what it did"}), units: plain},
    {row: row("thinking", {title: "Think it over", key: "working", turn_start: time - 1200}), units: plain},
    {row: row("waiting", {title: "Lead the audit", key: "waiting", turn_start: time - 2400, objective: "Audit every primitive"}), units: plain},
    {row: row("w1", {title: "Audit strings", parent: "waiting", key: "working", turn_start: time - 100, activity: "Grep"}), units: plain},
    {row: row("w2", {title: "Audit buffers", parent: "waiting", key: "completed", reply: "Clean."}), units: plain},
    {row: row("queued", {title: "Held back", key: "queued", queued: 2, turn_start: time - 3000}), units: plain},
    {row: row("limited", {title: "Out of quota", key: "limited", turn_start: time - 3600}), units: plain},
    {row: row("watching", {title: "Wait for CI", key: "watching", turn_start: time - 4000}), units: plain},
    {row: row("long", {title: "A title that goes on and on ".repeat(8).trim(), key: "completed", cwd: "/home/alice/a-project-with-a-very-long-directory-name-indeed", reply: "Words ".repeat(40)}), units: plain},
    {row: row("untitled", {title: null, key: "idle", model: null, harness: null, provider: null}), units: plain},
    {row: row("lines", {title: "Two\nlines, 100% of them", key: "completed", reply: "# First\nsecond", last_time: time - DAY}), units: plain},
    {row: row("greek", {title: "Διόρθωση του αναλυτή", key: "completed", reply: "Έτοιμο.", last_time: time - DAY}), units: plain},
    {row: row("japanese", {title: "パーサーを直す 🚀", key: "completed", reply: "完了しました。", last_time: time - 3 * DAY}), units: plain},
    {row: row("ended", {title: "Long over", key: "ended", last_time: time - 40 * DAY}), units: plain},
    {row: row("settled", {title: "Put away", key: "settled", last_time: time - 50 * DAY}), units: plain},
  ];
  return {
    generation: "gallery", sessions,
    providers: [{name: "claude", models: [{id: "sonnet-4", label: "Sonnet 4", efforts: ["medium", "high"]}]}],
    projects: [{cwd: "/home/alice/web/server", last_time: time}],
  };
}
