import {appendOutput, OUTPUT_LINES} from "./output.js";
import {el} from "./dom.js";
import {copyButton} from "./clipboard.js";
// The chat: draws a session's events as the Romacs agent chat buffer does
// (romacs-agent-log.el, `romacs-agent-log-draw`).  History and live events
// go through the same `draw`, in seq order.

import {renderMarkdown, updateMarkdown} from "./markdown.js";
import {toolRow, toolEnded} from "./rows.js";
import {receivedMessages, sentMessage} from "./messages.js";
import {imageThumb, mediaCard} from "./images.js";
import {extractPromptMedia, normalizeAttachments, promptMediaSummary} from "./media.js";
const G = {
  prompt: "❯", steer: "↪", thinking: "💭", tool: "·", output: "⎿", running: "⋮",
  turnEnd: "✻", asks: "◆", allowed: "✓", denied: "✗", plan: "☰", rolledBack: "↶",
  from: "←", to: "→", brief: "⑂", image: "▣",
};
const SUBAGENT_TOOLS = new Set(["Agent", "Task"]);
const QUIET_STATUS = new Set(["requesting", "selection armed"]);

const clock = time => time ? new Date(time * 1000).toLocaleTimeString([], {hour: "2-digit", minute: "2-digit", hour12: false}) : null;
const json = value => typeof value === "string" ? value : JSON.stringify(value, null, 2);

// Fill a tool's call row: its glyph, then the row, then what the call
// came to, kept visible when the row is cut short.  `base` is the row as
// it started; a finished row that extends it carries the outcome.
function fillRow(node, text, base) {
  node.type = "button";
  if (!node.hasAttribute("aria-expanded")) node.setAttribute("aria-expanded", "false");
  const space = text.indexOf(" ");
  const glyph = space > 0 && space <= 2 ? text.slice(0, space) : "";
  const cut = base && text.length > base.length && text.startsWith(base) ? base.length : text.length;
  node.replaceChildren(
    ...(glyph ? [el("span", "glyph", glyph), " "] : []),
    el("span", "what", text.slice(glyph ? space + 1 : 0, cut)));
  if (cut < text.length) node.append(el("span", "outcome", text.slice(cut)));
  return node;
}

// A line whose full text a tap shows and hides.
function expandable(entry, full) {
  if (!full) return entry;
  entry.classList.add("expandable");
  entry.addEventListener("click", event => {
    if (event.target.closest("a, button") || getSelection().toString()) return;
    const open = entry.querySelector(":scope > .full");
    if (open) open.remove(); else entry.append(el("pre", "full", full));
  });
  return entry;
}

// What a message shows at first; a tap shows the rest.
const QUOTE_LINES = 4, QUOTE_LENGTH = 280;
const TONES = {completed: "ok", done: "ok", failed: "failed", error: "failed", waiting: "you", unstarted: "failed"};
const HUES = 4;

export class Chat {
  // PAINTED runs after each frame that drew new words or rows.  VISIT opens
  // the session a message names, by its id if it has one, and its title.
  constructor(root, {painted = () => {}, visit = () => {}} = {}) {
    this.root = root;
    this.painted = painted;
    this.visit = visit;
    this.frame = 0;
    this.reset();
  }

  reset() {
    this.root.replaceChildren();
    this.stream = null;      // the text or thinking block taking deltas
    this.thought = null;     // the last thinking block
    this.calls = new Map();  // tool id -> {entry, rowNode, under, name, input, row, live}
    this.round = {blocks: [], over: false};   // this round's text blocks, dimmed but the last when it ends
    this.leading = this.round;                // the first one drawn, which older words can join
    this.dirty = new Set();
    this.hues = new Map();   // who wrote -> their colour, in the order they came
    this.messages = 0;
    if (this.frame) cancelAnimationFrame(this.frame);
    this.frame = 0;
  }

  jump(id) {
    const entry = this.calls.get(id)?.entry;
    if (!entry) return null;
    return () => {
      const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
      entry.scrollIntoView({block: "center", behavior: still ? "auto" : "smooth"});
      entry.classList.remove("flash");
      void entry.offsetWidth;
      entry.classList.add("flash");
    };
  }

  // Where EVENT goes: under the call it belongs to (a subagent's work), else the chat.
  where(event) {
    const call = event.parent && this.calls.get(event.parent);
    return call ? call.under : this.root;
  }

  put(entry, event) {
    this.where(event).append(entry);
    return entry;
  }

  closeStream() {
    if (this.stream) this.flushNow(this.stream);
    this.stream = null;
  }

  draw(event) {
    switch (event.type) {
      case "input": return this.input(event);
      case "incoming": return this.input(event);
      case "arrival": return event.from === "background task" ? this.background(event) : this.received(event);
      case "delta": return event.text && this.streamText(event, "text");
      case "thinking": return event.text && this.streamText(event, "thinking");
      case "message-end": return this.closeStream();
      case "tool": return this.tool(event);
      case "tool-output": return this.toolOutput(event);
      case "task": return this.task(event);
      case "approval": return this.approval(event);
      case "attributed": return this.attributed(event);
      case "plan": return this.plan(event);
      case "attachments": return this.attachments(event);
      case "done": return this.done(event);
      case "error": return this.line(event, "error", `${G.denied} ${event.text || "error"}`);
      case "unstarted": return this.line(event, "error", `${G.denied} ${event.text || "never started"}`);
      case "status": return event.text && !QUIET_STATUS.has(event.text) && this.note(event, event.text);
      case "compacted": return this.compacted(event);
      case "exit": return event.status !== 0 && this.note(event, `harness exited (${event.status})`);
      case "renewed": return this.note(event, event.provider ? `switched to ${event.provider}: a new conversation, briefed on this one`
        : event.why === "clear" ? "cleared: a new conversation" : `renewed: a new conversation${event.why ? ` (${event.why})` : ""}`);
      case "forked": return this.note(event, `forked from ${event.title || event.from}`);
      case "rolled-back": return this.line(event, "note", `${G.rolledBack} rolled back ${event.turns ?? ""} turn${event.turns === 1 ? "" : "s"}`);
      case "replied": return this.note(event, `replied to ${event.message}`);
      case "selection": return this.note(event, `${label(event.from)} → ${label(event.to)}`);
      case "unknown": return this.note(event, event.method || "a line Romacs does not read");
      default: return null;
    }
  }

  line(event, kind, text) {
    this.closeStream();
    return this.put(el("div", `entry ${kind}`, text), event);
  }

  note(event, text) {
    return this.line(event, "note", `· ${text}`);
  }

  // The user's words, or messages from other sessions each opening a round of their own.
  input(event) {
    if (event.messages?.length) return this.received(event);
    this.closeStream();
    this.endRound();
    const {items, text} = extractPromptMedia(event);
    const entry = el("div", `entry prompt${event.steer ? " steer" : ""}`);
    const head = el("div", "prompt-line");
    if (event.text) head.append(copyButton("prompt", () => event.text));
    head.append(el("span", "mark", event.steer ? G.steer : G.prompt));
    if (text) head.append(el("span", "words", text));
    else if (items.length) head.append(el("span", "words dim", promptMediaSummary(items)));
    entry.append(head);
    const images = items.filter(item => item.kind === "image" && item.url);
    const media = items.filter(item => (item.kind === "audio" || item.kind === "video") && item.url);
    if (images.length) {
      const thumbs = el("div", "thumbs");
      for (const item of images) thumbs.append(imageThumb(item.url, item.name));
      entry.append(thumbs);
    }
    if (media.length) {
      const list = el("div", "media-list");
      for (const item of media) list.append(mediaCard(item.url, item.kind, item.name));
      entry.append(list);
    }
    if (!images.length && event.images && event.images.length) {
      head.append(el("span", "badge", `[${event.images.length} image${event.images.length > 1 ? "s" : ""}]`));
    }
    this.put(entry, event);
  }

  attachments(event) {
    this.closeStream();
    const {items, compare} = normalizeAttachments(event);
    if (!items.length) return;
    const entry = el("div", "entry attachments");
    const byPath = new Map(items.map(item => [item.path, item]));
    const compareItems = compare ? compare.map(path => byPath.get(path)).filter(item => item && item.kind === "image" && item.url) : [];
    const shown = new Set();
    if (compareItems.length === 2) {
      const grid = el("div", "compare");
      const labels = ["Before", "After"];
      compareItems.forEach((item, index) => {
        shown.add(item.path);
        const card = el("figure", "attach-card");
        card.append(imageThumb(item.url, item.alt), el("figcaption", null, `${labels[index]} · ${item.alt}`));
        grid.append(card);
      });
      entry.append(grid);
    }
    const restImages = items.filter(item => item.kind === "image" && item.url && !shown.has(item.path));
    if (restImages.length) {
      const thumbs = el("div", "thumbs");
      for (const item of restImages) {
        const card = el("figure", "attach-card");
        card.append(imageThumb(item.url, item.alt));
        if (item.alt) card.append(el("figcaption", null, item.alt));
        thumbs.append(card);
      }
      entry.append(thumbs);
    }
    const mediaItems = items.filter(item => (item.kind === "audio" || item.kind === "video") && item.url && !shown.has(item.path));
    if (mediaItems.length) {
      const list = el("div", "media-list");
      for (const item of mediaItems) list.append(mediaCard(item.url, item.kind, item.alt));
      entry.append(list);
    }
    const files = items.filter(item => !item.url);
    if (files.length) {
      const list = el("div", "attach-files");
      for (const item of files) list.append(el("span", "attach-file", `${G.image} ${item.alt}`));
      entry.append(list);
    }
    this.put(entry, event);
  }

  // The harness's own work under this session, not another session's words.
  background(event) {
    expandable(this.note(event, `${event.from} ${event.state || "said"}${event.text ? `: ${event.text}` : ""}`), event.full);
  }

  received(event) {
    this.closeStream();
    for (const message of receivedMessages(event)) {
      if (!event.parent) this.endRound();
      const entry = this.message("incoming", {
        ...message, who: message.from, glyph: G.from, note: message.state, tone: TONES[message.state],
      });
      this.put(entry, event);
    }
  }

  // Under a call that sent a message, the message; the call's own row would
  // only say so again.
  sent(call, event) {
    const message = sentMessage(call.name, call.input, call.output);
    if (!message) return;
    call.entry.classList.add("sends");
    call.entry.insertBefore(this.message("sent", {
      ...message, who: message.to, glyph: message.brief ? G.brief : G.to, note: message.model, time: event.time,
    }), call.under);
  }

  hueOf(who) {
    if (!this.hues.has(who)) this.hues.set(who, this.hues.size % HUES);
    return this.hues.get(who);
  }

  // One session's words to another: who, and a link to them; how it went; when.
  message(way, {who, session, glyph, note, tone, time, text}) {
    this.messages++;
    const entry = el("div", `entry message ${way}`);
    entry.dataset.hue = this.hueOf(who);
    if (tone) entry.dataset.tone = tone;
    // Only sessions write in; what is sent may go to a harness's subagent.
    const known = session || way === "incoming";
    const name = el(known ? "button" : "span", "who", `${glyph} ${who}`);
    if (known) {
      name.title = `Open ${who}`;
      name.onclick = () => this.visit(session, who);
    }
    const head = el("div", "head"), body = el("div", "quote markdown");
    head.append(name);
    if (note) head.append(el("span", "state", note));
    if (time) head.append(el("time", "", clock(time)));
    body.append(renderMarkdown(text));
    entry.append(head, body);
    if (text.length > QUOTE_LENGTH || text.split("\n").filter(line => line.trim()).length > QUOTE_LINES) {
      const more = el("button", "more", "… more");
      const toggle = () => {
        const open = entry.classList.toggle("open");
        more.textContent = open ? "less" : "… more";
        more.setAttribute("aria-expanded", String(open));
      };
      more.setAttribute("aria-expanded", "false");
      more.onclick = toggle;
      entry.classList.add("long");
      entry.append(more);
      body.onclick = event => {
        if (!event.target.closest("a, audio, video, button, .media-card") && !getSelection().toString()) toggle();
      };
    }
    return entry;
  }

  streamText(event, kind) {
    const key = `${kind}|${event.message || ""}|${event.parent || ""}`;
    if (!this.stream || this.stream.key !== key) {
      this.closeStream();
      const entry = el(kind === "thinking" ? "button" : "div", `entry ${kind}`);
      if (kind === "thinking") {
        entry.append(el("span", "mark", G.thinking), el("span", "body"));
        entry.type = "button";
        entry.setAttribute("aria-expanded", "false");
        entry.onclick = () => entry.setAttribute("aria-expanded", String(entry.classList.toggle("open")));
      } else {
        entry.append(copyButton("reply", () => stream.text), el("div", "body markdown"));
        if (!event.parent) { this.round.blocks.push(entry); this.foldThought(); }
      }
      this.put(entry, event);
      const stream = {key, kind, entry, text: "", nested: !!event.parent};
      if (kind === "thinking") this.thought = stream;
      this.stream = stream;
    }
    this.stream.text += event.text;
    this.flushSoon(this.stream);
  }

  // Markdown re-renders once per frame while text streams in.
  flushSoon(stream) {
    this.dirty.add(stream);
    this.paintSoon();
  }

  paintSoon() {
    if (!this.frame) this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      for (const each of this.dirty) this.flushNow(each, true);
      this.painted();
    });
  }

  flushNow(stream, streaming = false) {
    this.dirty.delete(stream);
    const body = stream.entry.querySelector(".body");
    if (stream.kind === "thinking") this.drawThinking(stream, body);
    else if (streaming) stream.cursor = updateMarkdown(body, stream.text, stream.cursor);
    else {
      // The final pass also mounts any media deferred while streaming.
      stream.cursor = undefined;
      body.replaceChildren(renderMarkdown(stream.text));
    }
  }

  // Claude Code gives what an agent says between tool calls as thinking too,
  // the last paragraph of it: that one is shown whole, the thought before it folds.
  drawThinking(stream, body) {
    const text = stream.text.trim();
    const cut = stream.nested ? -1 : text.lastIndexOf("\n\n");
    body.textContent = cut < 0 ? text : text.slice(0, cut);
    if (cut < 0) return;
    stream.words = text.slice(cut).trim();
    if (!stream.said) {
      stream.said = el("div", "entry text");
      stream.said.append(copyButton("reply", () => stream.words), el("div", "body markdown"));
      stream.entry.after(stream.said);
    }
    stream.said.querySelector(".body").replaceChildren(renderMarkdown(stream.words));
  }

  // Words that follow a thought as text are the agent's own: all of the thought folds.
  foldThought() {
    const {said, entry, text} = this.thought ?? {};
    if (!said || said !== this.root.lastElementChild) return;
    said.remove();
    entry.querySelector(".body").textContent = text.trim();
  }

  tool(event) {
    if (event.state === "started") return this.toolStarted(event);
    const call = this.calls.get(event.id);
    if (!call || call.ended) return this.toolUnseen(event);
    this.toolEnded(call, event);
  }

  toolStarted(event) {
    this.closeStream();
    const row = toolRow(event.name, event.input);
    const entry = el("div", "entry tool running");
    const rowNode = fillRow(el("button", "call-row"), row);
    const under = el("div", "under");
    entry.append(rowNode, under);
    rowNode.addEventListener("click", () => toggleDetails(entry, call));
    const call = {entry, rowNode, under, name: event.name, input: event.input, row, live: null, output: null, ended: false,
      subagent: SUBAGENT_TOOLS.has(event.name)};
    this.calls.set(event.id, call);
    this.put(entry, event);
  }

  toolEnded(call, event) {
    if (event.input) call.input = event.input;
    call.output = event.output ?? "";
    call.ended = true;
    call.preview = null;
    call.entry.classList.remove("running");
    if (call.live) { call.live.remove(); call.live = null; }
    if (event.state === "failed") {
      call.entry.classList.add("failed");
      fillRow(call.rowNode, toolRow(call.name, call.input));
      const why = String(call.output).replace(/<\/?tool_use_error>/g, "").trim();
      call.entry.insertBefore(el("pre", "output", `${G.output} ${appendOutput(null, why).text}`), call.under);
    } else {
      const ended = toolEnded(call.name, call.input, call.row, call.output, event.state);
      if (ended) fillRow(call.rowNode, ended, call.row);
      this.sent(call, event);
    }
  }

  toolUnseen(event) {
    this.closeStream();
    const failed = event.state === "failed";
    const entry = el("div", `entry tool${failed ? " failed" : ""}`);
    const row = toolRow(event.name, event.input);
    const rowNode = fillRow(el("button", "call-row"), failed ? `${G.denied} ${event.name} failed`
      : toolEnded(event.name, event.input, row, event.output, event.state) || `${G.tool} ${event.name} ended`, row);
    entry.append(rowNode);
    const call = {name: event.name, input: event.input, output: event.output};
    rowNode.addEventListener("click", () => toggleDetails(entry, call));
    this.put(entry, event);
  }

  toolOutput(event) {
    const call = this.calls.get(event.id);
    if (!call || !event.text) return;
    call.preview = appendOutput(call.preview, event.text);
    if (!call.live) {
      call.live = el("pre", "live");
      call.entry.classList.add("running");
      call.entry.insertBefore(call.live, call.under);
    }
    const lines = call.preview.count;
    call.live.textContent = `${G.running} running: ${lines} line${lines === 1 ? "" : "s"} so far\n${call.preview.text}`;
  }

  // What work under a call says of itself (a subagent, a background job).
  task(event) {
    const call = this.calls.get(event.id) || [...this.calls.values()].find(each => each.task && each.task === event.task);
    if (call && event.state === "started" && event.task) call.task = event.task;
    const subagent = event.subagent || (call && call.subagent);
    if (call && subagent) call.subagent = true;
    let text = null;
    if (event.state === "backgrounded") text = "moved to the background";
    else if (event.state === "progress" && event.activity && !subagent && !(call && call.activity === event.activity)) text = `now: ${event.activity}`;
    else if (["completed", "failed", "stopped"].includes(event.state) && !(subagent && !call && !event.summary)) {
      text = event.state + (event.summary && !(subagent && call && call.ended) ? `: ${event.summary}` : "");
    }
    if (call && event.state === "progress" && text) call.activity = event.activity;
    if (!text) return;
    if (!call) return this.note(event, `${subagent ? "subagent" : "task"} ${text}`);
    call.under.append(el("div", "entry note", `· ${text}`));
  }

  approval(event) {
    if (event.policy) return;
    const request = event.request || {};
    const what = request.tool ? toolRow(request.tool.name, request.tool.input)
      : request.kind === "question" ? "a question" : request.kind || "approval";
    this.line(event, "asks", `${G.asks} waits on you: ${what}`);
  }

  attributed(event) {
    const actor = event.actor || {kind: event.by || "unknown"};
    const allowed = event.decision === "allow";
    const who = actor.kind === "user" ? (actor.login || "you") : actor.kind;
    const text = `${allowed ? G.allowed : G.denied} ${allowed ? "allowed" : "denied"}${event.scope && event.scope !== "once" ? ` for the ${event.scope}` : ""} by ${who}${event.reason ? `: ${event.reason}` : ""}`;
    this.line(event, allowed ? "answer" : "answer denied", text);
  }

  plan(event) {
    this.closeStream();
    const entry = el("div", "entry plan");
    entry.append(el("div", "head", `${G.plan} Plan`));
    const body = el("div", "body markdown");
    body.append(renderMarkdown(event.text || ""));
    entry.append(body, copyButton("plan", () => event.text || ""));
    this.put(entry, event);
  }

  compacted(event) {
    const summary = event.text || "";
    const entry = this.line(event, "note", `· context compacted\n${summary.split("\n").slice(0, OUTPUT_LINES).join("\n")}`);
    expandable(entry, summary);
  }

  done(event) {
    this.closeStream();
    const reason = event.reason || (event.error && event.text);
    if (reason) this.put(el("div", "entry error", `${G.denied} ${reason}`), event);
    const parts = [event.interrupted && "interrupted", event.duration != null && `${Math.round(event.duration)}s`, clock(event.time)].filter(Boolean);
    const entry = el("div", "entry turn");
    entry.append(el("span", "glyph", G.turnEnd), ` ${parts.join(" · ")}`);
    if (event.cost != null) entry.title = `This turn cost $${event.cost.toFixed(2)}.`;
    this.put(entry, event);
    this.endRound();
  }

  // A round's prose before its last block dims, so its answer stands out.
  endRound() {
    this.round.over = true;
    dimRound(this.round);
    this.round = {blocks: [], over: false};
  }

  // Draw EVENTS above what is drawn, where a history can be cut (pieces.js):
  // apart, with a stream and a round of their own, then put there at once.
  drawAbove(events) {
    const {root, stream, thought, round, leading} = this;
    const first = {blocks: [], over: false};
    Object.assign(this, {root: document.createDocumentFragment(), stream: null, thought: null, round: first});
    for (const event of events) this.draw(event);
    this.closeStream();
    const above = this.root, last = this.round;
    Object.assign(this, {root, stream, thought, round, leading: last === first ? leading : first});
    leading.blocks.unshift(...last.blocks);   // the round the cut went through
    if (leading.over) dimRound(leading);
    root.prepend(above);
  }
}

function dimRound({blocks}) {
  for (const block of blocks.slice(0, -1)) block.classList.add("dim");
}

function label(selection) {
  if (!selection) return "harness's own";
  return [selection.model, selection.effort].filter(Boolean).join(" · ") || "harness's own";
}

function toggleDetails(entry, call) {
  const open = entry.querySelector(":scope > .details");
  entry.querySelector(".call-row").setAttribute("aria-expanded", String(!open));
  if (open) { open.remove(); return; }
  const details = el("div", "details");
  for (const key of ["input", "output"]) {
    if (call[key] == null || call[key] === "") continue;
    const heading = el("div", "label", key);
    const pre = el("pre", null, json(call[key]));
    heading.append(copyButton("tool " + key, () => pre.textContent));
    details.append(heading, pre);
  }
  entry.insertBefore(details, entry.querySelector(":scope > .under"));
}
