import assert from "node:assert/strict";
import test from "node:test";
import {
  assetUrl,
  contentTypeForFile,
  extractPromptMedia,
  localAbsPath,
  localMediaFromUrl,
  mediaKind,
  mediaKindForFile,
  normalizeAttachments,
  promptMediaSummary,
  uploadSizeError,
} from "../web/media.js";

test("assetUrl encodes absolute paths and rejects relative ones", () => {
  assert.equal(assetUrl("/tmp/a b.png"), "/image?path=%2Ftmp%2Fa%20b.png");
  assert.equal(assetUrl("relative.png"), null);
  assert.equal(assetUrl("//evil.example/a.png"), null);
  assert.equal(assetUrl(null), null);
});

test("mediaKind, assetUrl, and localMediaFromUrl handle supported audio/video/image formats", () => {
  for (const ext of ["png", "jpg", "jpeg", "webp", "gif"]) {
    assert.equal(mediaKind(`/tmp/f.${ext}`), "image");
    assert.equal(assetUrl(`/tmp/f.${ext}`), `/image?path=%2Ftmp%2Ff.${ext}`);
  }
  for (const ext of ["wav", "mp3", "ogg", "m4a", "WAV", "M4A"]) {
    assert.equal(mediaKind(`/tmp/a.${ext}`), "audio");
    assert.equal(assetUrl(`/tmp/a.${ext}`), `/media?path=%2Ftmp%2Fa.${ext}`);
  }
  for (const ext of ["mp4", "webm", "MP4", "WebM"]) {
    assert.equal(mediaKind(`/tmp/v.${ext}`), "video");
    assert.equal(assetUrl(`/tmp/v.${ext}`), `/media?path=%2Ftmp%2Fv.${ext}`);
  }
  assert.equal(mediaKind("/tmp/doc.txt"), null);
  assert.equal(mediaKind("/tmp/clip.avi"), null);
  assert.equal(mediaKind("/tmp/clip.mp4:12"), null);
  assert.equal(mediaKind("/tmp/evil.toString"), null);
  assert.equal(localAbsPath("file:///tmp/my%20clip.m4a"), "/tmp/my clip.m4a");
  assert.equal(localAbsPath("https://example.com/a.mp3"), null);
  assert.equal(localAbsPath("//host/a.mp3"), null);
  assert.deepEqual(localMediaFromUrl("file:///tmp/my%20clip.ogg"), {
    path: "/tmp/my clip.ogg",
    kind: "audio",
    url: "/media?path=%2Ftmp%2Fmy%20clip.ogg",
    name: "my clip.ogg",
  });
});

test("mediaKindForFile, contentTypeForFile, and uploadSizeError classify and validate files purely", () => {
  assert.equal(mediaKindForFile({name: "voice.m4a", type: ""}), "audio");
  assert.equal(mediaKindForFile({name: "clip.wav", type: "audio/wav"}), "audio");
  assert.equal(mediaKindForFile({name: "blob", type: "audio/mpeg"}), "audio");
  assert.equal(mediaKindForFile({name: "blob", type: "audio/ogg; codecs=opus"}), "audio");
  assert.equal(mediaKindForFile({name: "blob", type: "audio/x-m4a"}), "audio");
  assert.equal(mediaKindForFile({name: "demo.webm", type: ""}), "video");
  assert.equal(mediaKindForFile({name: "blob", type: "video/mp4"}), "video");
  assert.equal(mediaKindForFile({name: "shot.webp", type: "image/webp"}), "image");
  assert.equal(mediaKindForFile({name: "notes.txt", type: "text/plain"}), null);
  assert.equal(mediaKindForFile({name: "movie.mkv", type: "video/x-matroska"}), null);
  assert.equal(mediaKindForFile({name: "blob", type: "constructor"}), null);

  assert.equal(contentTypeForFile({name: "shot.png", type: "image/png"}), "image/png");
  assert.equal(contentTypeForFile({name: "voice.m4a", type: ""}), "audio/mp4");
  assert.equal(contentTypeForFile({name: "unknown.bin", type: ""}), "application/octet-stream");

  const MiB = 1024 * 1024;
  assert.equal(uploadSizeError({name: "ok.png", type: "image/png", size: 20 * MiB}), null);
  assert.equal(uploadSizeError({name: "big.png", type: "image/png", size: 20 * MiB + 1}), "big.png exceeds the 20 MiB limit.");
  assert.equal(uploadSizeError({name: "big.wav", type: "audio/wav", size: 50 * MiB + 1}), "big.wav exceeds the 50 MiB limit.");
  assert.equal(uploadSizeError({name: "big.mp4", type: "video/mp4", size: 100 * MiB + 1}), "big.mp4 exceeds the 100 MiB limit.");
});

test("extractPromptMedia collects event.images and markdown image links without duplicates", () => {
  const result = extractPromptMedia({
    text: "Check this [image](/tmp/shot.png) and ![alt](</tmp/my photo.jpg>)",
    images: ["/tmp/shot.png", "/tmp/extra.webp"],
  });
  assert.deepEqual(result.paths, ["/tmp/shot.png", "/tmp/extra.webp", "/tmp/my photo.jpg"]);
  assert.equal(result.text, "Check this  and");
});

test("extractPromptMedia keeps the ~ of a path under home", () => {
  const {items} = extractPromptMedia({text: "[Wide](~/shots/wide.png) and ~/shots/narrow.png\n~/clip.mp4"});
  assert.deepEqual(items.map(item => item.path).sort(), ["~/clip.mp4", "~/shots/narrow.png", "~/shots/wide.png"]);
  assert.equal(items.find(item => item.kind === "image").url, "/image?path=~%2Fshots%2Fwide.png");
  assert.equal(localAbsPath("~other/a.png"), null);
  assert.equal(localAbsPath("~//a.png"), null);
});

test("extractPromptMedia leaves non-absolute links and plain text alone", () => {
  const links = extractPromptMedia({
    text: "See [image](https://example.com/a.png) and [doc](/tmp/readme.md)",
  });
  assert.deepEqual(links.paths, []);
  assert.equal(links.text, "See [image](https://example.com/a.png) and [doc](/tmp/readme.md)");

  const plain = extractPromptMedia({text: "Hello   \nworld  "});
  assert.deepEqual(plain.paths, []);
  assert.equal(plain.text, "Hello\nworld");
});

test("extractPromptMedia extracts local audio/video markdown links, standalone paths, and inline paths", () => {
  const standalone = extractPromptMedia({
    text: "Please transcribe\n/tmp/voice.m4a\n/tmp/demo.webm",
  });
  assert.equal(standalone.text, "Please transcribe");
  assert.deepEqual(standalone.items.map(i => [i.path, i.kind, i.url]), [
    ["/tmp/voice.m4a", "audio", "/media?path=%2Ftmp%2Fvoice.m4a"],
    ["/tmp/demo.webm", "video", "/media?path=%2Ftmp%2Fdemo.webm"],
  ]);

  const inline = extractPromptMedia({
    text: "Compare /tmp/a.wav and </tmp/my clip.mp3>, ignore https://example.com/b.mp4 and /tmp/a.mp4:10",
  });
  assert.equal(inline.text, "Compare /tmp/a.wav and </tmp/my clip.mp3>, ignore https://example.com/b.mp4 and /tmp/a.mp4:10");
  assert.deepEqual(inline.items.map(i => [i.path, i.kind]), [
    ["/tmp/my clip.mp3", "audio"],
    ["/tmp/a.wav", "audio"],
  ]);

  const onlyMedia = extractPromptMedia({
    text: "file:///tmp/take%201.ogg",
  });
  assert.equal(onlyMedia.text, "");
  assert.equal(promptMediaSummary(onlyMedia.items), "1 audio");
  assert.deepEqual(onlyMedia.paths, ["/tmp/take 1.ogg"]);
});

test("normalizeAttachments separates images, audio, video, files, and compare pairs", () => {
  const result = normalizeAttachments({
    attachments: [
      {path: "/tmp/before.png", kind: "image", alt: "Before"},
      {path: "/tmp/after.png", kind: "image", alt: "After"},
      {path: "/tmp/log.txt", kind: "file", alt: "Build log"},
      {path: "/tmp/voice.wav", kind: "audio", alt: "Voice"},
      {path: "/tmp/demo.mp4", kind: "file", alt: "Demo clip"},
    ],
    compare: ["/tmp/before.png", "/tmp/after.png"],
  });
  assert.equal(result.items.length, 5);
  assert.equal(result.items[0].url, "/image?path=%2Ftmp%2Fbefore.png");
  assert.equal(result.items[2].url, null);
  assert.equal(result.items[3].kind, "audio");
  assert.equal(result.items[3].url, "/media?path=%2Ftmp%2Fvoice.wav");
  assert.equal(result.items[4].kind, "video");
  assert.equal(result.items[4].url, "/media?path=%2Ftmp%2Fdemo.mp4");
  assert.deepEqual(result.compare, ["/tmp/before.png", "/tmp/after.png"]);
});
