import assert from "node:assert/strict";
import test from "node:test";
import {extractPromptImages, imageUrl, normalizeAttachments} from "../web/images.js";

test("imageUrl encodes absolute paths and rejects relative ones", () => {
  assert.equal(imageUrl("/tmp/a b.png"), "/image?path=%2Ftmp%2Fa%20b.png");
  assert.equal(imageUrl("relative.png"), null);
  assert.equal(imageUrl(null), null);
});

test("extractPromptImages collects event.images and markdown image links without duplicates", () => {
  const result = extractPromptImages({
    text: "Check this [image](/tmp/shot.png) and ![alt](</tmp/my photo.jpg>)",
    images: ["/tmp/shot.png", "/tmp/extra.webp"],
  });
  assert.deepEqual(result.paths, ["/tmp/shot.png", "/tmp/extra.webp", "/tmp/my photo.jpg"]);
  assert.equal(result.text, "Check this  and");
});

test("extractPromptImages leaves non-absolute links alone", () => {
  const result = extractPromptImages({
    text: "See [image](https://example.com/a.png) and [doc](/tmp/readme.md)",
  });
  assert.deepEqual(result.paths, []);
  assert.equal(result.text, "See [image](https://example.com/a.png) and [doc](/tmp/readme.md)");
});

test("normalizeAttachments separates images, files, and compare pairs", () => {
  const result = normalizeAttachments({
    attachments: [
      {path: "/tmp/before.png", kind: "image", alt: "Before"},
      {path: "/tmp/after.png", kind: "image", alt: "After"},
      {path: "/tmp/log.txt", kind: "file", alt: "Build log"},
    ],
    compare: ["/tmp/before.png", "/tmp/after.png"],
  });
  assert.equal(result.items.length, 3);
  assert.equal(result.items[0].url, "/image?path=%2Ftmp%2Fbefore.png");
  assert.equal(result.items[2].url, null);
  assert.deepEqual(result.compare, ["/tmp/before.png", "/tmp/after.png"]);
});
