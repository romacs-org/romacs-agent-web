import test from "node:test";
import assert from "node:assert/strict";
import {messageParts} from "../web/attachments.js";

test("send keeps native images and references playable files in order", () => {
  assert.deepEqual(messageParts("Review", ["/a.mp4", "/b.png", "/c d.wav"]), {
    text: "Review\n\n[Attachment](</a.mp4>)\n[Attachment](</c d.wav>)", images: ["/b.png"],
  });
});

test("start carries even a lone image in its prompt", () => {
  assert.deepEqual(messageParts("", ["/a.jpg"], false), {text: "![Attachment](</a.jpg>)"});
});
