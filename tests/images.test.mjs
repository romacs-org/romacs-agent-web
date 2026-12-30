import assert from "node:assert/strict";
import test from "node:test";
import {makeTray, uploadMedia} from "../web/images.js";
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

test("uploadMedia enforces size limits and uploads with resolved Content-Type and asset URL", async () => {
  const prevFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({url, init});
    return {
      ok: true,
      status: 200,
      json: async () => ({path: "/u/voice.m4a"}),
    };
  };
  try {
    await assert.rejects(
      () => uploadMedia({name: "huge.png", type: "image/png", size: 21 * 1024 * 1024}),
      /exceeds the 20 MiB limit/,
    );
    assert.equal(calls.length, 0);

    const file = {name: "voice.m4a", type: "", size: 1024};
    const result = await uploadMedia(file);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "/upload");
    assert.equal(calls[0].init.method, "POST");
    assert.equal(calls[0].init.headers["Content-Type"], "audio/mp4");
    assert.deepEqual(result, {path: "/u/voice.m4a", url: "/media?path=%2Fu%2Fvoice.m4a"});
  } finally {
    globalThis.fetch = prevFetch;
  }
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
