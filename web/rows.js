// Port of romacs-agent-rows.el (and fallback in romacs-agent-log.el) to pure ES module.
// No dependencies, no DOM; plain strings with faces stripped.

const GLYPHS = Object.freeze({
  tool: "\u00B7",          // ·
  message: "\u2709\uFE0E", // ✉︎
  delegate: "\u2442",      // ⑂
  romacs: "\u25C8",        // ◈
  tasks: "\u25F7",         // ◷
  result: "\u21D2",        // ⇒
  listing: "\u25A4",       // ▤
  restart: "\u21BB",       // ↻
  devCheck: "\u2691",      // ⚑
  ok: "\u2713",            // ✓
  failed: "\u2717",        // ✗
  read: "\u25E7",          // ◧
  edit: "\u270E",          // ✎
  search: "\u2315",        // ⌕
  fetch: "\u2197",         // ↗
  webSearch: "\u25CD",     // ◍
  todos: "\u2610",         // ☐
  eval: "\u03BB",          // λ
  shell: "$",
});

const READ_LIMIT = 1024 * 1024;
const SI_PREFIXES = ["", "k", "M", "G", "T", "P", "E", "Z", "Y", "R", "Q"];
const FAILED_STATES = new Set(["failed", "error", "cancelled", "unstarted"]);
const EMPTY_OBJ = Object.freeze({});

const COMMAND_OUTCOMES = [
  {
    commandRe: /(?:^|[^A-Za-z0-9_])git(?: -C [^ ]+)? commit(?=$|[^A-Za-z0-9_])/i,
    outputRe: /^\[[^\] ]+ ([0-9a-f]{7,})\] (.*)$/mi,
    format: (m) => `${GLYPHS.ok} committed ${m[1]} ${m[2]}`,
  },
  {
    commandRe: /(?:^|[^A-Za-z0-9_])git(?: -C [^ ]+)? merge(?=$|[^A-Za-z0-9_])/i,
    outputRe: /^(?:Merge made by|Fast-forward)/mi,
    format: () => `${GLYPHS.ok} merged`,
  },
];

/* Helpers */

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asObject(value) {
  return isPlainObject(value) ? value : EMPTY_OBJ;
}

function field(table, key) {
  if (!isPlainObject(table)) return null;
  const v = table[key];
  return typeof v === "string" ? v : null;
}

function get(table, key) {
  if (!isPlainObject(table) || !Object.prototype.hasOwnProperty.call(table, key)) return null;
  const v = table[key];
  return v === undefined ? null : v;
}

function emacsTrim(text) {
  return text.replace(/^[ \t\n\r]+|[ \t\n\r]+$/g, "");
}

function emacsTrimRight(text) {
  return text.replace(/[ \t\n\r]+$/g, "");
}

function plural(n, word) {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

function isZeroWidth(cp) {
  return (
    cp === 0x200B || cp === 0x200C || cp === 0x200D || cp === 0xFEFF ||
    (cp >= 0x0300 && cp <= 0x036F) ||
    (cp >= 0x1AB0 && cp <= 0x1AFF) ||
    (cp >= 0x1DC0 && cp <= 0x1DFF) ||
    (cp >= 0x20D0 && cp <= 0x20FF) ||
    (cp >= 0xFE00 && cp <= 0xFE0F) ||
    (cp >= 0xFE20 && cp <= 0xFE2F) ||
    (cp >= 0xE0100 && cp <= 0xE01EF)
  );
}

function isWideChar(cp) {
  return (
    cp >= 0x1100 && (
      cp <= 0x115F ||
      cp === 0x2329 || cp === 0x232A ||
      (cp >= 0x2E80 && cp <= 0x303E) ||
      (cp >= 0x3040 && cp <= 0xA4CF) ||
      (cp >= 0xAC00 && cp <= 0xD7A3) ||
      (cp >= 0xF900 && cp <= 0xFAFF) ||
      (cp >= 0xFE10 && cp <= 0xFE19) ||
      (cp >= 0xFE30 && cp <= 0xFE6F) ||
      (cp >= 0xFF00 && cp <= 0xFF60) ||
      (cp >= 0xFFE0 && cp <= 0xFFE6) ||
      (cp >= 0x1F300 && cp <= 0x1FAFF) ||
      (cp >= 0x20000 && cp <= 0x3FFFD)
    )
  );
}

function charWidth(cp) {
  if (cp === 0x09) return 8;
  if (cp < 0x20 || cp === 0x7F) return 2; // Emacs ^X control char display width
  if (isZeroWidth(cp)) return 0;
  if (isWideChar(cp)) return 2;
  return 1;
}

function stringWidth(str) {
  let width = 0;
  for (const ch of str) {
    width += charWidth(ch.codePointAt(0));
  }
  return width;
}

function truncateToWidth(str, endColumn, ellipsis = "\u2026") {
  const strWidth = stringWidth(str);
  if (strWidth <= endColumn) return str;
  const ellipsisWidth = ellipsis ? stringWidth(ellipsis) : 0;
  let target = endColumn;
  let suffix = "";
  if (endColumn < strWidth && strWidth > ellipsisWidth) {
    target = endColumn - ellipsisWidth;
    suffix = ellipsis;
  }
  let col = 0;
  let out = "";
  for (const ch of str) {
    if (col >= target) break;
    const w = charWidth(ch.codePointAt(0));
    if (col + w > target) break;
    col += w;
    out += ch;
  }
  return out + suffix;
}

function readableP(text) {
  return typeof text !== "string" || text.length <= READ_LIMIT;
}

function clip(text) {
  return readableP(text) ? text : text.slice(0, READ_LIMIT);
}

function fileSizeHumanReadableSI(size) {
  let n = size;
  let i = 0;
  while (n >= 1000 && i < SI_PREFIXES.length - 1) {
    n /= 1000;
    i++;
  }
  const frac = n % 1;
  const num = (n < 10 && frac >= 0.05 && frac < 0.95) ? n.toFixed(1) : n.toFixed(0);
  return num + SI_PREFIXES[i];
}

function rowsSize(text) {
  return `${fileSizeHumanReadableSI(text.length)} characters`;
}

function countLines(text) {
  if (typeof text !== "string" || text.length === 0) return 0;
  const s = clip(text);
  const end = s.endsWith("\n") ? s.length - 1 : s.length;
  let breaks = 0;
  for (let i = 0; i < end; i++) {
    if (s.charCodeAt(i) === 10) breaks++;
  }
  return breaks + 1;
}

function rowsExtent(text) {
  return readableP(text) ? plural(countLines(text), "line") : rowsSize(text);
}

function countNonBlankLines(text) {
  if (typeof text !== "string" || /^[ \t\n]*No (?:matches|files) found/i.test(text)) return 0;
  let count = 0;
  for (const line of text.split("\n")) {
    if (/^[ \t]*[^ \t\n]/.test(line)) count++;
  }
  return count;
}

function firstLine(text) {
  const head = (typeof text === "string" ? text : "").slice(0, 4096);
  const m = /^[ \t\n\r]*/.exec(head);
  const from = m ? m[0].length : 0;
  const nl = head.indexOf("\n", from);
  return emacsTrim(nl === -1 ? head.slice(from) : head.slice(from, nl));
}

function parseJsonObject(output) {
  if (typeof output !== "string" || !readableP(output)) return null;
  try {
    const value = JSON.parse(output);
    return isPlainObject(value) ? value : null;
  } catch {
    return null;
  }
}

/* Path helpers */

function abbreviateFileName(path) {
  return path.replace(/^\/(?:home|Users)\/[^/]+(?=\/|$)/, "~");
}

function directoryFileName(path) {
  if (!path || path === "/") return path;
  const stripped = path.replace(/\/+$/, "");
  return stripped === "" ? "/" : stripped;
}

function fileNameDirectory(path) {
  const idx = path.lastIndexOf("/");
  return idx === -1 ? null : path.slice(0, idx + 1);
}

function fileNameNondirectory(path) {
  const idx = path.lastIndexOf("/");
  return idx === -1 ? path : path.slice(idx + 1);
}

function rowsDirectory(path) {
  if (typeof path !== "string") return "";
  const dir = fileNameDirectory(path);
  if (dir === null) return "";
  return `  ${abbreviateFileName(directoryFileName(dir))}`;
}

function rowsPath(path, span = "") {
  if (typeof path !== "string") return "";
  return `${fileNameNondirectory(directoryFileName(path))}${span || ""}${rowsDirectory(path)}`;
}

/* Outcome and state helpers */

function romacsPrefix(text) {
  return `${GLYPHS.romacs} ${text}`;
}

function rowsName(name) {
  if (typeof name === "string") {
    const m = /^mcp__[^_]+(?:_[^_]+)*__(.+)$/s.exec(name);
    return m ? m[1] : name;
  }
  return "tool";
}

function rowsSaidState(state) {
  if (FAILED_STATES.has(state)) return ` \u00B7 ${GLYPHS.failed} ${state}`;
  return ` \u00B7 ${state}`;
}

function rowsState(record) {
  const state = field(record, "state");
  const status = field(record, "status");
  const said = (status !== null && FAILED_STATES.has(status)) ? status : (state ?? status);
  return said !== null ? rowsSaidState(said) : "";
}

function rowsStarted(record) {
  const state = field(record, "state") ?? field(record, "status");
  if (state === "running" || state === "starting") return " \u00B7 started";
  return rowsState(record);
}

function rowsRecordSaid(record) {
  const state = field(record, "status") ?? field(record, "state");
  const what = field(record, "title") ?? field(record, "name") ?? field(record, "id");
  if (state !== null || what !== null) {
    const parts = [];
    if (state !== null) parts.push(state);
    if (what !== null) parts.push(truncateToWidth(firstLine(what), 48));
    return parts.join(" \u00B7 ");
  }
  return plural(Object.keys(record).length, "field");
}

function rowsTextSaid(output) {
  const count = countLines(output);
  if (count !== 1) return plural(count, "line");
  const line = firstLine(output);
  const clause = emacsTrim(line.slice(0, Math.min(line.length, 200)).split(/ *[(;]/)[0]);
  return truncateToWidth(clause, 48);
}

function rowsOutcome(output) {
  if (!readableP(output)) return ` \u00B7 ${rowsSize(output)}`;
  let value = null;
  if (typeof output === "string" && /^[ \t\n]*[[{]/.test(output)) {
    try {
      value = JSON.parse(output);
    } catch {
      value = null;
    }
  }
  const err = isPlainObject(value) ? field(value, "error") : null;
  if (err !== null) return ` \u00B7 ${firstLine(err)}`;

  let said = null;
  if (isPlainObject(value)) {
    said = rowsRecordSaid(value);
  } else if (Array.isArray(value)) {
    said = plural(value.length, "item");
  } else if (typeof output === "string" && /[^ \t\n\r]/.test(output)) {
    said = rowsTextSaid(output);
  }
  if (said === null || said === "") return "";
  return ` \u00B7 ${said}`;
}

/* Tool-specific helpers */

function rowsBrief(input) {
  if (!isPlainObject(input)) return "";
  const values = [];
  for (const [key, value] of Object.entries(input)) {
    if (key === "instance") continue;
    let text = null;
    if (typeof value === "string") text = value;
    else if (typeof value === "number") text = String(value);
    else if (value === true) text = key;
    if (text !== null) {
      values.push(emacsTrim(text).replace(/[ \t\n]+/g, " "));
    }
  }
  return values.join(" \u00B7 ");
}

function rowsInstance(model, harness, provider) {
  const trimmed = (model !== null && harness !== null)
    ? (model.startsWith(`${harness}-`) ? model.slice(harness.length + 1) : model)
    : null;
  if (trimmed !== null && provider !== null) return `${trimmed}@${provider}`;
  if (trimmed !== null) return trimmed;
  return provider;
}

function rowsDelegated(title, instance) {
  return `${GLYPHS.delegate} ${title}${instance !== null ? ` \u00B7 ${instance}` : ""}`;
}

function rowsReport(output) {
  const raw = typeof output === "string" ? output : "";
  const handback = /^\[Subagent hand-back\][\s\S]*?The report follows:[ \t]*\n/.exec(raw);
  let report = emacsTrimRight(handback ? raw.slice(handback[0].length) : raw);
  if (report.endsWith("</usage>")) {
    let open = -1;
    let from = Math.max(0, report.length - 2048);
    while (true) {
      const idx = report.indexOf("<usage>", from);
      if (idx === -1) break;
      open = idx;
      from = idx + 1;
    }
    if (open !== -1 && report.indexOf("</usage>", open) === report.length - "</usage>".length) {
      report = emacsTrimRight(report.slice(0, open));
    }
  }
  const agentIdMatch = /\n[ \t]*agentId: [^\n]*$/.exec(report);
  if (agentIdMatch) {
    report = report.slice(0, agentIdMatch.index);
  }
  return emacsTrim(report);
}

function agentRow(input) {
  return rowsDelegated(field(input, "description") ?? "task", field(input, "subagent_type"));
}

function agentEnded(input, output) {
  const base = agentRow(input);
  const report = rowsReport(output ?? "");
  const record = parseJsonObject(report);
  const line = record ? null : firstLine(report);
  if (record && (field(record, "state") !== null || field(record, "status") !== null)) {
    return base + rowsStarted(record);
  }
  if (record && (field(record, "conversationId") !== null || field(record, "conversation_id") !== null)) {
    return `${base} \u00B7 started`;
  }
  if (line !== null && line !== "") {
    return `${base} \u00B7 ${truncateToWidth(line, 60)}`;
  }
  return base;
}

function subagentTarget(input) {
  const title = field(input, "recipient_title");
  if (title !== null) return title;
  let id = field(input, "recipient");
  if (id === null) {
    const recs = get(input, "receivers");
    if (Array.isArray(recs) && recs.length > 0 && typeof recs[0] === "string") {
      id = recs[0];
    }
  }
  if (id !== null && id !== "") {
    if (/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-/.test(id)) return id.slice(0, 8);
    return truncateToWidth(firstLine(id), 36);
  }
  return "subagent";
}

function manageSubagents(input, past) {
  const action = field(input, "action") ?? "list";
  const ids = get(input, "conversation_ids");
  const count = Array.isArray(ids) ? ids.length : null;
  let verb;
  if (action === "kill_all") {
    verb = past ? "stopped all subagents" : "stop all subagents";
  } else if (action === "kill") {
    verb = `${past ? "stopped" : "stop"} ${count && count > 1 ? plural(count, "subagent") : "subagent"}`;
  } else if (action === "list") {
    verb = "list subagents";
  } else {
    verb = `${action} subagents`;
  }
  return `${GLYPHS.tasks} ${verb}`;
}

function extractObjects(output, key) {
  const record = parseJsonObject(output);
  if (!record) return [];
  const arr = record[key];
  return Array.isArray(arr) ? arr.filter(isPlainObject) : [];
}

function watched(input) {
  const unit = field(input, "unit");
  if (unit !== null) return unit;
  const file = field(input, "file");
  if (file !== null) {
    const section = field(input, "section");
    return section !== null ? `${file} \u00A7 ${section}` : file;
  }
  return "its watches";
}

function rowsCommand(command) {
  if (typeof command === "string") return firstLine(command);
  if (Array.isArray(command) && command.every((w) => typeof w === "string")) {
    if (command.length === 3 && (command[1] === "-c" || command[1] === "-lc")) {
      return firstLine(command[2]);
    }
    return firstLine(command.join(" "));
  }
  return "";
}

function rowsShell(input) {
  const command = rowsCommand(get(input, "command"));
  const described = field(input, "description");
  const body = (described !== null && stringWidth(command) > 60) ? firstLine(described) : command;
  return `${GLYPHS.shell} ${body}`;
}

function rowsCommandOutcome(command, output) {
  if (typeof output !== "string") return null;
  for (const rule of COMMAND_OUTCOMES) {
    if (rule.commandRe.test(command)) {
      const m = rule.outputRe.exec(output);
      if (m) return rule.format(m);
    }
  }
  return null;
}

function readSpan(input) {
  const offset = get(input, "offset");
  const limit = get(input, "limit");
  const hasOffset = typeof offset === "number";
  const hasLimit = typeof limit === "number";
  if (hasOffset && hasLimit) return `:${Math.trunc(offset)}-${Math.trunc(offset + limit - 1)}`;
  if (hasOffset) return `:${Math.trunc(offset)}-`;
  if (hasLimit) return `:1-${Math.trunc(limit)}`;
  return "";
}

function rowsChange(pairs) {
  let added = 0;
  let removed = 0;
  for (const [oldStr, newStr] of pairs) {
    added += countLines(newStr);
    removed += countLines(oldStr);
  }
  return `+${added} \u2212${removed}`;
}

function rowsEdit(input) {
  const changes = get(input, "changes");
  const edits = get(input, "edits");
  if (Array.isArray(changes) && changes.length > 0) {
    const first = changes[0];
    const path = isPlainObject(first) ? field(first, "path") : null;
    const more = changes.length > 1 ? `  +${changes.length - 1} more` : "";
    return `${GLYPHS.edit} ${rowsPath(path)}${more}`;
  }
  if (Array.isArray(edits)) {
    const pairs = edits.map((e) => [field(e, "old_string"), field(e, "new_string")]);
    return `${GLYPHS.edit} ${rowsPath(field(input, "file_path"))}  ${rowsChange(pairs)}`;
  }
  return `${GLYPHS.edit} ${rowsPath(field(input, "file_path"))}  ${rowsChange([[field(input, "old_string"), field(input, "new_string")]])}`;
}

function rowsWhere(input) {
  const where = field(input, "path") ?? field(input, "glob");
  return where !== null ? `  in ${abbreviateFileName(where)}` : "";
}

function rowsSearched(input) {
  return `${GLYPHS.search} ${firstLine(field(input, "pattern") ?? "")}${rowsWhere(input)}`;
}

function rowsFound(unit) {
  return (input, output) => `${rowsSearched(input)} \u00B7 ${plural(countNonBlankLines(output), unit)}`;
}

function rowsAsked(input) {
  const questions = get(input, "questions");
  if (Array.isArray(questions) && questions.length > 0) {
    return `? ${firstLine(field(questions[0], "question") ?? "")}`;
  }
  return "? a question";
}

/* Tool renderers */

const RENDERERS = Object.freeze({
  romacs_task_send: {
    row: () => romacsPrefix(`${GLYPHS.message} \u2192 a task`),
    ended: (_input, output) => {
      const record = parseJsonObject(output);
      const title = field(record, "title") ?? "a task";
      return romacsPrefix(`${GLYPHS.message} \u2192 ${title} \u00B7 sent`);
    },
  },
  romacs_task_reply: {
    row: () => romacsPrefix(`${GLYPHS.message} reply`),
    ended: (_input, output) => {
      const title = field(parseJsonObject(output), "title");
      if (title === null) return null;
      return romacsPrefix(`${GLYPHS.message} \u2192 ${title} \u00B7 sent`);
    },
  },
  romacs_delegate_task: {
    row: (input) => {
      const target = get(input, "target");
      return romacsPrefix(rowsDelegated(
        field(input, "title") ?? "task",
        rowsInstance(field(target, "model"), null, field(target, "provider")),
      ));
    },
    ended: (input, output) => {
      const record = parseJsonObject(output);
      if (!record) return null;
      const target = get(input, "target");
      const title = field(record, "title") ?? field(input, "title") ?? "task";
      const instance = rowsInstance(
        field(record, "model") ?? field(target, "model"),
        field(record, "harness"),
        field(record, "provider") ?? field(target, "provider"),
      );
      return romacsPrefix(rowsDelegated(title, instance) + rowsStarted(record));
    },
  },
  Agent: {
    row: agentRow,
    ended: agentEnded,
  },
  Task: {
    row: agentRow,
    ended: agentEnded,
  },
  "Message subagent": {
    row: (input) => `${GLYPHS.message} \u2192 ${subagentTarget(input)}`,
    ended: (input, output) => {
      const outcome = rowsOutcome(output);
      return `${GLYPHS.message} \u2192 ${subagentTarget(input)}${outcome === "" ? " \u00B7 sent" : outcome}`;
    },
  },
  "Manage subagents": {
    row: (input) => manageSubagents(input, false),
    ended: (input, output) => manageSubagents(input, true) + rowsOutcome(output),
  },
  "Define subagent": {
    row: (input) => {
      const name = field(input, "name") ?? "subagent";
      const desc = field(input, "description");
      const tail = (desc !== null && emacsTrim(desc) !== "")
        ? ` \u00B7 ${truncateToWidth(firstLine(desc), 48)}`
        : "";
      return `${GLYPHS.delegate} define ${name}${tail}`;
    },
    ended: (input, output) => {
      const name = field(input, "name") ?? "subagent";
      return `${GLYPHS.delegate} defined ${name}${rowsOutcome(output)}`;
    },
  },
  romacs_task_status: {
    row: () => romacsPrefix(`${GLYPHS.tasks} a task`),
    ended: (_input, output) => {
      const record = parseJsonObject(output);
      const title = field(record, "title") ?? "a task";
      const status = field(record, "status");
      return romacsPrefix(`${GLYPHS.tasks} ${title}${status !== null ? rowsSaidState(status) : ""}`);
    },
  },
  romacs_task_list: {
    row: (input) => romacsPrefix(`${GLYPHS.tasks}${get(input, "all") === true ? " every session's tasks" : " tasks"}`),
    ended: (_input, output) => {
      const tasks = extractObjects(output, "tasks");
      let tail = "";
      for (const status of ["running", "waiting", "failed"]) {
        const n = tasks.filter((t) => t.status === status).length;
        if (n > 0) tail += ` \u00B7 ${n} ${status}`;
      }
      return romacsPrefix(`${GLYPHS.tasks} ${plural(tasks.length, "task")}${tail}`);
    },
  },
  romacs_task_watch: {
    row: (input) => romacsPrefix(`${GLYPHS.tasks}${get(input, "stop") === true ? " stop watching " : " watch "}${watched(input)}`),
    ended: (input, output) => {
      const record = parseJsonObject(output);
      const watching = record ? record.watching : null;
      const tail = (Array.isArray(watching) && watching.length > 1) ? ` \u00B7 ${watching.length} watches` : "";
      return romacsPrefix(`${GLYPHS.tasks}${get(input, "stop") === true ? " stopped watching " : " watching "}${watched(input)}${tail}`);
    },
  },
  romacs_eval: {
    row: (input) => {
      const code = emacsTrim(field(input, "code") ?? "").replace(/[ \t\n]+/g, " ");
      return romacsPrefix(`${GLYPHS.eval} ${code}`);
    },
    ended: (input, output) => {
      const code = emacsTrim(field(input, "code") ?? "").replace(/[ \t\n]+/g, " ");
      return romacsPrefix(
        `${GLYPHS.eval} ${truncateToWidth(code, 60)} ${GLYPHS.result} ${truncateToWidth(firstLine(output), 60)}`,
      );
    },
  },
  romacs_orchestrator_capabilities: {
    row: () => romacsPrefix(`${GLYPHS.listing} instances`),
    ended: (_input, output) => {
      const providers = extractObjects(output, "providers");
      const enabled = providers.filter((p) => p.enabled === true).length;
      const models = providers.reduce((sum, p) => sum + (Array.isArray(p.models) ? p.models.length : 0), 0);
      const enabledTail = enabled === providers.length ? "" : ` \u00B7 ${enabled} enabled`;
      return romacsPrefix(`${GLYPHS.listing} ${plural(providers.length, "instance")} \u00B7 ${plural(models, "model")}${enabledTail}`);
    },
  },
  romacs_limits: {
    row: () => romacsPrefix(`${GLYPHS.listing} limits`),
    ended: (_input, output) => {
      const harnesses = extractObjects(output, "harnesses");
      const suggestion = harnesses.length > 0 ? field(harnesses[0], "suggestion") : null;
      return romacsPrefix(`${GLYPHS.listing} limits${suggestion !== null ? ` \u00B7 ${suggestion}` : ""}`);
    },
  },
  romacs_restart_request: {
    row: (input) => {
      const target = field(input, "target");
      if (target !== null) {
        return romacsPrefix(`${GLYPHS.restart} restart into ${abbreviateFileName(target)} after this turn`);
      }
      return romacsPrefix(`${GLYPHS.restart} restart after this turn`);
    },
  },
  romacs_dev_check: {
    row: (input) => {
      const tree = field(input, "worktree");
      const tail = tree !== null ? ` \u00B7 ${fileNameNondirectory(directoryFileName(tree))}` : "";
      return romacsPrefix(`${GLYPHS.devCheck} dev-check${tail}`);
    },
    ended: (_input, output) => {
      const answer = parseJsonObject(output);
      const tail = (answer && answer.watched === true)
        ? " \u00B7 told at its end"
        : ` \u00B7 report ${abbreviateFileName(field(answer, "report") ?? "?")}`;
      return romacsPrefix(`${GLYPHS.devCheck} dev-check started${tail}`);
    },
  },
  Bash: {
    row: rowsShell,
    ended: (input, output) => {
      const said = rowsCommandOutcome(rowsCommand(get(input, "command")), output);
      return said !== null ? `${rowsShell(input)} \u00B7 ${said}` : null;
    },
  },
  Read: {
    row: (input) => `${GLYPHS.read} ${rowsPath(field(input, "file_path"), readSpan(input))}`,
    ended: (input, output) => `${GLYPHS.read} ${rowsPath(field(input, "file_path"), readSpan(input))} \u00B7 ${rowsExtent(output)}`,
  },
  Edit: {
    row: rowsEdit,
  },
  MultiEdit: {
    row: rowsEdit,
  },
  Write: {
    row: (input) => `${GLYPHS.edit} ${rowsPath(field(input, "file_path"))}  written \u00B7 ${rowsExtent(field(input, "content") ?? "")}`,
  },
  Grep: {
    row: rowsSearched,
    ended: rowsFound("line"),
  },
  Glob: {
    row: rowsSearched,
    ended: rowsFound("file"),
  },
  WebFetch: {
    row: (input) => {
      const url = field(input, "url") ?? "";
      return `${GLYPHS.fetch} ${url.replace(/^https?:\/\/(?:www\.)?/, "")}`;
    },
  },
  WebSearch: {
    row: (input) => `${GLYPHS.webSearch} ${firstLine(field(input, "query") ?? "")}`,
  },
  TodoWrite: {
    row: (input) => {
      const raw = get(input, "todos");
      const todos = Array.isArray(raw) ? raw : [];
      const done = todos.filter((t) => field(t, "status") === "completed").length;
      const now = todos.find((t) => field(t, "status") === "in_progress");
      const tail = now ? `  ${field(now, "activeForm") ?? field(now, "content") ?? ""}` : "";
      return `${GLYPHS.todos} ${done}/${todos.length} done${tail}`;
    },
  },
  AskUserQuestion: {
    row: rowsAsked,
    ended: (input, output) => {
      if (typeof output !== "string") return null;
      const answers = [];
      for (const m of output.matchAll(/="([^"]*)"/g)) {
        answers.push(m[1]);
      }
      if (answers.length === 0) return null;
      return `${rowsAsked(input)}  \u2192 ${answers.join(", ")}`;
    },
  },
});

function getRenderer(shortName) {
  if (Object.prototype.hasOwnProperty.call(RENDERERS, shortName)) {
    return RENDERERS[shortName];
  }
  if (shortName.startsWith("romacs_")) {
    return {
      row: (input) => {
        const brief = rowsBrief(input);
        const label = shortName.slice("romacs_".length).replaceAll("_", " ");
        return romacsPrefix(`${label}${brief === "" ? "" : `  ${brief}`}`);
      },
    };
  }
  return null;
}

function fallbackRow(shortName, input) {
  const described = field(input, "description");
  const raw = described !== null ? described : rowsBrief(input);
  const firstSeg = raw.split("\n")[0];
  const brief = truncateToWidth(firstSeg, 48, "\u2026");
  if (brief === "") return `${GLYPHS.tool} ${shortName}`;
  if (described !== null) return `${GLYPHS.tool} ${shortName} ${brief}`;
  return `${GLYPHS.tool} ${shortName}(${brief})`;
}

/* Public API */

export function toolRow(name, input) {
  const shortName = rowsName(name);
  const table = asObject(input);
  const renderer = getRenderer(shortName);
  if (renderer) return renderer.row(table);
  return fallbackRow(shortName, table);
}

export function toolEnded(name, input, row, output, state) {
  if (state != null && state !== "completed") return "";
  if (typeof output !== "string") return "";
  const baseRow = typeof row === "string" ? row : toolRow(name, input);
  if (!readableP(output)) {
    return `${baseRow} \u00B7 ${rowsSize(output)}`;
  }
  const shortName = rowsName(name);
  const renderer = getRenderer(shortName);
  const table = asObject(input);
  if (renderer && renderer.ended) {
    const custom = renderer.ended(table, output);
    if (typeof custom === "string") return custom;
  }
  const outcome = rowsOutcome(output);
  return outcome ? baseRow + outcome : "";
}
