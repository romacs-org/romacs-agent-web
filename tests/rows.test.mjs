import assert from "node:assert/strict";
import test from "node:test";
import {toolEnded, toolRow} from "../web/rows.js";

test("Unicode width clipping respects wide chars, combining marks, emoji, tabs and control chars", () => {
  // Exact 48 columns stays untouched; 49 columns clips to 47 + ellipsis.
  assert.equal(toolRow("custom", {description: "a".repeat(48)}), `· custom ${"a".repeat(48)}`);
  assert.equal(toolRow("custom", {description: "a".repeat(49)}), `· custom ${"a".repeat(47)}…`);

  // CJK wide chars (width 2): 24 fits (48 cols); 25 clips to 23 (46 cols) + ellipsis.
  assert.equal(toolRow("custom", {description: "中".repeat(24)}), `· custom ${"中".repeat(24)}`);
  assert.equal(toolRow("custom", {description: "中".repeat(25)}), `· custom ${"中".repeat(23)}…`);
  assert.equal(toolRow("custom", {description: `a${"中".repeat(24)}`}), `· custom a${"中".repeat(23)}…`);

  // Combining mark (width 0) fits when before boundary, dropped when right at cut target.
  assert.equal(toolRow("custom", {description: `${"a".repeat(48)}\u0301`}), `· custom ${"a".repeat(48)}\u0301`);
  assert.equal(toolRow("custom", {description: `${"a".repeat(46)}\u0301bcd`}), `· custom ${"a".repeat(46)}\u0301b…`);
  assert.equal(toolRow("custom", {description: `${"a".repeat(47)}\u0301bc`}), `· custom ${"a".repeat(47)}…`);

  // Emoji surrogate pairs (width 2) + variation selector (width 0).
  assert.equal(toolRow("custom", {description: "😀".repeat(24)}), `· custom ${"😀".repeat(24)}`);
  assert.equal(toolRow("custom", {description: "😀".repeat(25)}), `· custom ${"😀".repeat(23)}…`);
  assert.equal(toolRow("custom", {description: `a${"😀\uFE0F".repeat(24)}z`}), `· custom a${"😀\uFE0F".repeat(22)}😀…`);

  // Tabs (width 8) and control chars (width 2, Emacs ^X).
  assert.equal(toolRow("custom", {description: "\t".repeat(6)}), `· custom ${"\t".repeat(6)}`);
  assert.equal(toolRow("custom", {description: "\t".repeat(7)}), `· custom ${"\t".repeat(5)}…`);
  assert.equal(toolRow("custom", {description: `\x01\x7F${"x".repeat(44)}`}), `· custom \x01\x7F${"x".repeat(44)}`);
  assert.equal(toolRow("custom", {description: `\x01\x7F${"x".repeat(45)}`}), `· custom \x01\x7F${"x".repeat(43)}…`);
});

test("Emacs whitespace trimming strips only space, tab, CR and LF", () => {
  assert.equal(toolRow("custom", {arg: " \t\r\nhello\r\n\t "}), "· custom(hello)");
  assert.equal(toolRow("custom", {arg: "\u00A0kept\u00A0"}), "· custom(\u00A0kept\u00A0)");
  assert.equal(toolRow("custom", {arg: "\vkept\f"}), "· custom(\vkept\f)");
});

test("Bash shell rendering switches to description over 60 display columns and parses git outcomes", () => {
  assert.equal(toolRow("Bash", {command: "a".repeat(60), description: "desc"}), `$ ${"a".repeat(60)}`);
  assert.equal(toolRow("Bash", {command: "a".repeat(61), description: "desc\nmore"}), "$ desc");
  assert.equal(toolRow("Bash", {command: "中".repeat(30), description: "desc"}), `$ ${"中".repeat(30)}`);
  assert.equal(toolRow("Bash", {command: `${"中".repeat(30)}a`, description: "desc"}), "$ desc");
  assert.equal(toolRow("Bash", {command: ["bash", "-lc", "git status"]}), "$ git status");

  assert.equal(
    toolEnded("Bash", {command: ["git", "-C", "/tmp/repo", "commit", "-m", "hi"]}, null, "[main 1a2b3c4] Fix trim\n 1 file changed", "completed"),
    "$ git -C /tmp/repo commit -m hi · ✓ committed 1a2b3c4 Fix trim",
  );
  assert.equal(
    toolEnded("Bash", {command: "git merge topic"}, null, "Merge made by the 'ort' strategy.", "completed"),
    "$ git merge topic · ✓ merged",
  );
  assert.equal(
    toolEnded("Bash", {command: "echo hi"}, null, "ok", "completed"),
    "$ echo hi · ok",
  );
});

test("Delegation and subagent rows strip hand-back envelopes, usage blocks and agentId footers", () => {
  assert.equal(
    toolRow("mcp__romacs__romacs_delegate_task", {title: "Perf pass", target: {model: "opus", provider: "anthropic"}}),
    "◈ ⑂ Perf pass · anthropic",
  );
  assert.equal(
    toolEnded(
      "mcp__romacs__romacs_delegate_task",
      {title: "Perf pass", target: {provider: "anthropic"}},
      null,
      '{"title":"Perf pass","model":"claude-opus","harness":"claude","provider":"anthropic","state":"running"}',
      "completed",
    ),
    "◈ ⑂ Perf pass · opus@anthropic · started",
  );

  const report = "[Subagent hand-back]\nmeta: 1\nThe report follows: \n  Summary of work\n  \tagentId: deadbeef\n<usage>tokens: 12</usage>  ";
  assert.equal(
    toolEnded("Agent", {description: "Audit", subagent_type: "research"}, null, report, "completed"),
    "⑂ Audit · research · Summary of work",
  );
  assert.equal(
    toolEnded("Task", {description: "Worker"}, null, '{"conversation_id":"abc"}', "completed"),
    "⑂ Worker · started",
  );
  assert.equal(
    toolEnded("Task", {description: "Worker"}, null, '{"status":"failed"}', "completed"),
    "⑂ Worker · ✗ failed",
  );

  assert.equal(toolRow("Message subagent", {recipient: "12345678-1234-5678-9abc-def012345678"}), "✉︎ → 12345678");
  assert.equal(toolRow("Message subagent", {receivers: ["x".repeat(40)]}), `✉︎ → ${"x".repeat(35)}…`);
  assert.equal(toolEnded("Manage subagents", {action: "kill", conversation_ids: ["a", "b"]}, null, "", "completed"), "◷ stopped 2 subagents");
  assert.equal(toolRow("Define subagent", {name: "reviewer", description: "Checks diffs"}), "⑂ define reviewer · Checks diffs");
});

test("Outcome formatting handles JSON records, arrays, errors, clauses, states and Grep/Glob counts", () => {
  assert.equal(toolEnded("custom", {}, null, '{"error":"bad input\\nmore"}', "completed"), "· custom · bad input");
  assert.equal(toolEnded("custom", {}, null, '{"status":"ok","title":"Ready"}', "completed"), "· custom · ok · Ready");
  assert.equal(toolEnded("custom", {}, null, '{"a":1,"b":2}', "completed"), "· custom · 2 fields");
  assert.equal(toolEnded("custom", {}, null, "[1, 2, 3]", "completed"), "· custom · 3 items");
  assert.equal(toolEnded("custom", {}, null, "Saved file (3 bytes)", "completed"), "· custom · Saved file");
  assert.equal(toolEnded("custom", {}, null, "Done; next step", "completed"), "· custom · Done");
  assert.equal(toolEnded("custom", {}, null, "\r{\"status\":\"ok\"}", "completed"), "· custom · {\"status\":\"ok\"}");
  assert.equal(toolEnded("custom", {}, null, "a\nb\n", "completed"), "· custom · 2 lines");
  assert.equal(toolEnded("custom", {}, null, "   \t\r\n ", "completed"), "");
  assert.equal(toolEnded("custom", {}, null, "ok", "failed"), "");

  assert.equal(toolEnded("Grep", {pattern: "foo", path: "/home/alice/repo"}, null, "  \nNo matches found\n", "completed"), "⌕ foo  in ~/repo · 0 lines");
  assert.equal(toolEnded("Grep", {pattern: "foo"}, null, "a.js\n\n  b.js\n   \t\nc.js\n", "completed"), "⌕ foo · 3 lines");
  assert.equal(toolEnded("Glob", {pattern: "*.js"}, null, "No files found", "completed"), "⌕ *.js · 0 files");
});

test("Large outputs and long leading whitespace stay bounded and linear", () => {
  const oversized = "x".repeat(1024 * 1024 + 50000);
  assert.equal(toolEnded("Read", {file_path: "/home/alice/a.js"}, null, oversized, "completed"), "◧ a.js  ~ · 1.1M characters");
  assert.equal(toolEnded("custom", {}, null, oversized, "completed"), "· custom · 1.1M characters");

  const longWs = `${" ".repeat(40000)}done`;
  assert.equal(toolEnded("Agent", {description: "ws"}, null, longWs, "completed"), "⑂ ws · done");
  assert.equal(toolRow("custom", {description: `${"a".repeat(100000)}\nsecond`}), `· custom ${"a".repeat(47)}…`);

  const manyLines = `${"match\n".repeat(5000)}\n`;
  assert.equal(toolEnded("Grep", {pattern: "match"}, null, manyLines, "completed"), "⌕ match · 5000 lines");
  assert.equal(toolEnded("Read", {file_path: "/tmp/big.txt"}, null, manyLines, "completed"), "◧ big.txt  /tmp · 5001 lines");
});
