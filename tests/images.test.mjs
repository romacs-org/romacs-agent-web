import assert from "node:assert/strict";
import test from "node:test";
import {
  assetUrl,
  extractPromptImages,
  extractPromptMedia,
  imageUrl,
  localAbsPath,
  localMediaFromUrl,
  makeTray,
  mediaKind,
  mediaKindForFile,
  mediaUrl,
  normalizeAttachments,
  promptMediaSummary,
} from "../web/images.js";
import {renderMarkdown} from "../web/markdown.js";
import {Chat} from "../web/chat.js";

function installDom() {
  const prevDoc = globalThis.document;
  const prevCreate = URL.createObjectURL;
  const prevRevoke = URL.revokeObjectURL;
  const created = [];
  const revoked = [];
  let blobSeq = 0;

  class MockElement {
    constructor(tag) {
      this.tagName = tag.toUpperCase();
      this.className = "";
      this.children = [];
      this.attrs = new Map();
      this.listeners = new Map();
      this.textContent = "";
      this._classes = new Set();
      this.classList = {
        add: (...names) => names.forEach(n => this._classes.add(n)),
        remove: (...names) => names.forEach(n => this._classes.delete(n)),
        contains: n => this._classes.has(n),
        toggle: n => (this._classes.has(n) ? (this._classes.delete(n), false) : (this._classes.add(n), true)),
      };
    }
    setAttribute(name, value) { this.attrs.set(name, String(value)); }
    getAttribute(name) { return this.attrs.has(name) ? this.attrs.get(name) : null; }
    removeAttribute(name) { this.attrs.delete(name); }
    append(...nodes) {
      for (const n of nodes) {
        if (n && n.tagName === "#FRAGMENT") this.children.push(...n.children);
        else this.children.push(typeof n === "string" ? {nodeType: 3, textContent: n} : n);
      }
    }
    appendChild(n) { this.append(n); return n; }
    removeChild(node) { this.children = this.children.filter(c => c !== node); }
    replaceChild(node, old) { this.children[this.children.indexOf(old)] = node; }
    replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    dispatch(type, event = {}) {
      let prevented = false;
      const ev = {type, preventDefault() { prevented = true; }, ...event};
      for (const fn of this.listeners.get(type) || []) fn(ev);
      return prevented;
    }
    closest() { return null; }
    contains() { return false; }
    findAll(pred, out = []) {
      if (pred(this)) out.push(this);
      for (const c of this.children) {
        if (c instanceof MockElement) c.findAll(pred, out);
      }
      return out;
    }
  }

  class MockFragment extends MockElement {
    constructor() { super("#fragment"); }
    get firstChild() { return this.children[0] || null; }
  }

  globalThis.document = {
    createElement: tag => new MockElement(tag),
    createDocumentFragment: () => new MockFragment(),
    createTextNode: text => ({nodeType: 3, textContent: String(text)}),
    getElementById: () => null,
  };
  URL.createObjectURL = file => {
    const url = `blob:test-${++blobSeq}-${file.name || "file"}`;
    created.push(url);
    return url;
  };
  URL.revokeObjectURL = url => { revoked.push(url); };

  return {
    MockElement,
    created,
    revoked,
    restore() {
      globalThis.document = prevDoc;
      URL.createObjectURL = prevCreate;
      URL.revokeObjectURL = prevRevoke;
    },
  };
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return {promise, resolve, reject};
}

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

test("imageUrl encodes absolute paths and rejects relative ones", () => {
  assert.equal(imageUrl("/tmp/a b.png"), "/image?path=%2Ftmp%2Fa%20b.png");
  assert.equal(imageUrl("relative.png"), null);
  assert.equal(imageUrl("//evil.example/a.png"), null);
  assert.equal(imageUrl(null), null);
});

test("mediaKind, mediaUrl, assetUrl, and localMediaFromUrl handle supported audio/video/image formats", () => {
  for (const ext of ["png", "jpg", "jpeg", "webp", "gif"]) {
    assert.equal(mediaKind(`/tmp/f.${ext}`), "image");
    assert.equal(assetUrl(`/tmp/f.${ext}`), `/image?path=%2Ftmp%2Ff.${ext}`);
  }
  for (const ext of ["wav", "mp3", "ogg", "m4a", "WAV", "M4A"]) {
    assert.equal(mediaKind(`/tmp/a.${ext}`), "audio");
    assert.equal(mediaUrl(`/tmp/a.${ext}`), `/media?path=%2Ftmp%2Fa.${ext}`);
    assert.equal(assetUrl(`/tmp/a.${ext}`), `/media?path=%2Ftmp%2Fa.${ext}`);
  }
  for (const ext of ["mp4", "webm", "MP4", "WebM"]) {
    assert.equal(mediaKind(`/tmp/v.${ext}`), "video");
    assert.equal(assetUrl(`/tmp/v.${ext}`), `/media?path=%2Ftmp%2Fv.${ext}`);
  }
  assert.equal(mediaKind("/tmp/doc.txt"), null);
  assert.equal(mediaKind("/tmp/clip.avi"), null);
  assert.equal(mediaKind("/tmp/clip.mp4:12"), null);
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

test("mediaKindForFile classifies by extension and MIME and rejects unsupported files", () => {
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

test("renderMarkdown renders local image/audio/video links and bare paths while keeping code and remote links safe", () => {
  const dom = installDom();
  try {
    const partial = renderMarkdown("- [clip](/tmp/hello.mp3)", {streaming: true});
    assert.equal(partial.findAll(n => n.tagName === "AUDIO").length, 0);
    const frag = renderMarkdown([
      "Audio [clip](/tmp/hello.mp3) and bare /tmp/example.wav.",
      "/tmp/voice.wav",
      "Video ![demo](</tmp/my demo.webm>) and file:///tmp/cap.mp4",
      "Image ![shot](/tmp/shot.png) and remote [link](https://example.com/x.mp4)",
      "Code `/tmp/not-player.mp3` and source /tmp/a.mp4:12 and /tmp/readme.md",
    ].join("\n\n"));

    const audios = frag.findAll(n => n.tagName === "AUDIO");
    const videos = frag.findAll(n => n.tagName === "VIDEO");
    const imgs = frag.findAll(n => n.tagName === "IMG");
    const links = frag.findAll(n => n.tagName === "A");
    const codes = frag.findAll(n => n.tagName === "CODE");
    const paths = frag.findAll(n => n.tagName === "SPAN" && n.className === "path");

    assert.deepEqual(audios.map(n => n.src), [
      "/media?path=%2Ftmp%2Fhello.mp3",
      "/media?path=%2Ftmp%2Fvoice.wav",
    ]);
    assert.deepEqual(videos.map(n => n.src), [
      "/media?path=%2Ftmp%2Fmy%20demo.webm",
      "/media?path=%2Ftmp%2Fcap.mp4",
    ]);
    assert.equal(videos.every(n => n.controls && n.playsInline), true);
    assert.deepEqual(imgs.map(n => n.src), ["/image?path=%2Ftmp%2Fshot.png"]);
    assert.deepEqual(links.map(n => n.getAttribute("href")), ["https://example.com/x.mp4"]);
    assert.deepEqual(codes.map(n => n.textContent), ["/tmp/not-player.mp3"]);
    assert.deepEqual(paths.map(n => n.textContent), ["/tmp/example.wav", "/tmp/a.mp4:12", "/tmp/readme.md"]);
  } finally {
    dom.restore();
  }
});

test("Chat renders audio/video in prompts and attachments without breaking image compare", () => {
  const dom = installDom();
  try {
    const root = document.createElement("div");
    const chat = new Chat(root);
    chat.draw({
      type: "input",
      text: "/tmp/voice.m4a",
      images: ["/tmp/a.png"],
    });
    chat.draw({
      type: "attachments",
      attachments: [
        {path: "/tmp/before.png", kind: "image", alt: "Before"},
        {path: "/tmp/after.png", kind: "image", alt: "After"},
        {path: "/tmp/song.ogg", kind: "audio", alt: "Song"},
        {path: "/tmp/clip.mp4", kind: "video", alt: "Clip"},
        {path: "/tmp/log.txt", kind: "file", alt: "log.txt"},
      ],
      compare: ["/tmp/before.png", "/tmp/after.png"],
    });

    const audios = root.findAll(n => n.tagName === "AUDIO");
    const videos = root.findAll(n => n.tagName === "VIDEO");
    const imgs = root.findAll(n => n.tagName === "IMG");
    assert.deepEqual(audios.map(n => n.src), [
      "/media?path=%2Ftmp%2Fvoice.m4a",
      "/media?path=%2Ftmp%2Fsong.ogg",
    ]);
    assert.deepEqual(videos.map(n => n.src), ["/media?path=%2Ftmp%2Fclip.mp4"]);
    assert.deepEqual(imgs.map(n => n.src), [
      "/image?path=%2Ftmp%2Fa.png",
      "/image?path=%2Ftmp%2Fbefore.png",
      "/image?path=%2Ftmp%2Fafter.png",
    ]);
  } finally {
    dom.restore();
  }
});

test("makeTray supports audio/video/image preview, paste, drop, all paths(), and prevents upload races on clear/send", async () => {
  const dom = installDom();
  try {
    const container = document.createElement("div");
    const input = document.createElement("input");
    const trigger = document.createElement("button");
    const textarea = document.createElement("textarea");
    const notices = [];
    const uploadingSnapshots = [];
    const calls = [];

    const tray = makeTray({
      container,
      input,
      trigger,
      textarea,
      onChange: () => uploadingSnapshots.push(tray.uploading()),
      notice: msg => notices.push(msg),
      upload: (file, {signal}) => {
        const d = deferred();
        calls.push({file, signal, ...d});
        return d.promise;
      },
    });

    // 1. Multi-file drop queues all files immediately so uploading() never flips false mid-batch.
    const f1 = {name: "shot.png", type: "image/png"};
    const f2 = {name: "voice.m4a", type: "audio/mp4"};
    const f3 = {name: "demo.webm", type: "video/webm"};
    const prevented = textarea.dispatch("drop", {
      dataTransfer: {types: ["Files"], files: [f1, f2, f3]},
    });
    assert.equal(prevented, true);
    assert.equal(tray.uploading(), true);
    assert.equal(calls.length, 1);
    assert.equal(container.findAll(n => n.tagName === "IMG").length, 1);
    assert.equal(container.findAll(n => n.tagName === "AUDIO").length, 1);
    assert.equal(container.findAll(n => n.tagName === "VIDEO").length, 1);

    // Finish first upload: uploading() MUST still be true while f2 and f3 remain!
    calls[0].resolve({path: "/u/shot.png", url: "/image?path=%2Fu%2Fshot.png"});
    await flush();
    assert.equal(tray.uploading(), true);
    assert.equal(calls.length, 2);

    calls[1].resolve({path: "/u/voice.m4a", url: "/media?path=%2Fu%2Fvoice.m4a"});
    await flush();
    assert.equal(tray.uploading(), true);
    assert.equal(calls.length, 3);

    calls[2].resolve({path: "/u/demo.webm", url: "/media?path=%2Fu%2Fdemo.webm"});
    await flush();
    assert.equal(tray.uploading(), false);
    assert.deepEqual(tray.paths(), ["/u/shot.png", "/u/voice.m4a", "/u/demo.webm"]);
    // Every snapshot before the final completion had uploading === true.
    assert.equal(uploadingSnapshots.slice(0, -1).every(Boolean), true);

    // 2. Race on clear/send: paste 2 files, clear while first is in flight.
    const p1 = {name: "a.wav", type: "audio/wav"};
    const p2 = {name: "b.mp4", type: "video/mp4"};
    const pastePrevented = textarea.dispatch("paste", {
      clipboardData: {
        items: [
          {kind: "file", type: "audio/wav", getAsFile: () => p1},
          {kind: "file", type: "video/mp4", getAsFile: () => p2},
        ],
      },
    });
    assert.equal(pastePrevented, true);
    assert.equal(tray.uploading(), true);
    assert.equal(calls.length, 4);
    const inFlight = calls[3];

    // Simulate clear() on send or session switch while p1 is uploading and p2 is queued.
    tray.clear();
    assert.equal(inFlight.signal.aborted, true);
    assert.equal(tray.uploading(), false);
    assert.deepEqual(tray.paths(), []);

    // Even if the in-flight upload resolves late (ignoring abort), it must NOT resurrect or start p2.
    inFlight.resolve({path: "/u/a.wav", url: "/media?path=%2Fu%2Fa.wav"});
    await flush();
    assert.equal(calls.length, 4);
    assert.deepEqual(tray.paths(), []);
    assert.equal(notices.length, 0);

    // 3. Race when in-flight upload rejects late after clear(): no stale notice.
    textarea.dispatch("drop", {
      dataTransfer: {types: ["Files"], files: [{name: "late.ogg", type: "audio/ogg"}]},
    });
    assert.equal(calls.length, 5);
    const lateFail = calls[4];
    tray.clear();
    lateFail.reject(new Error("network failed"));
    await flush();
    assert.equal(notices.length, 0);
    assert.deepEqual(tray.paths(), []);

    // 4. Plain text paste is not intercepted; unsupported file drop notifies cleanly.
    const textPrevented = textarea.dispatch("paste", {
      clipboardData: {items: [{kind: "string", type: "text/plain", getAsFile: () => null}]},
    });
    assert.equal(textPrevented, false);

    textarea.dispatch("drop", {
      dataTransfer: {types: ["Files"], files: [{name: "readme.txt", type: "text/plain"}]},
    });
    assert.equal(notices.length, 1);
    assert.match(notices[0], /Unsupported file type/i);
    assert.equal(dom.created.length, dom.revoked.length);
  } finally {
    dom.restore();
  }
});
