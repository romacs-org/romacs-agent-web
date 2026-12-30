import test from "node:test";
import assert from "node:assert/strict";
import {appendOutput} from "../web/output.js";

test("live output matches a full five-line preview across packet boundaries", () => {
  let preview, output = "";
  for (const chunk of ["\n", "a\nb\nc\nd\ne", "f\n", "\n\n", "g", "\n".repeat(1000), "h\r", "\ni\nj"]) {
    preview = appendOutput(preview, chunk);
    output += chunk;
    assert.equal(preview.count, output.split("\n").length);
    assert.equal(preview.text, output.replace(/\n+$/, "").split("\n").slice(-5).join("\n"));
  }
});
