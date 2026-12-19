// Media attachment helpers: pure path/type classification & URL encoding for
// images (PNG/JPEG/WebP/GIF via /image?path=) and audio/video (WAV/MP3/OGG/
// M4A/MP4/WebM via /media?path=), upload via POST /upload, inline/card players,
// composer attachment tray (picker/paste/drop), and full-size image lightbox.

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "webp", "gif"]);
const AUDIO_EXTS = new Set(["wav", "mp3", "ogg", "m4a"]);
const VIDEO_EXTS = new Set(["mp4", "webm"]);

const EXT_TO_MIME = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  wav: "audio/wav",
  mp3: "audio/mpeg",
  ogg: "audio/ogg",
  m4a: "audio/mp4",
  mp4: "video/mp4",
  webm: "video/webm",
};

const MIME_TO_KIND = {
  "image/png": "image",
  "image/jpeg": "image",
  "image/webp": "image",
  "image/gif": "image",
  "audio/wav": "audio",
  "audio/x-wav": "audio",
  "audio/wave": "audio",
  "audio/vnd.wave": "audio",
  "audio/mpeg": "audio",
  "audio/mp3": "audio",
  "audio/ogg": "audio",
  "application/ogg": "audio",
  "audio/mp4": "audio",
  "audio/x-m4a": "audio",
  "audio/m4a": "audio",
  "video/mp4": "video",
  "video/webm": "video",
  "audio/webm": "video",
};

const MEDIA_EXT_PATTERN = "png|jpe?g|webp|gif|wav|mp3|ogg|m4a|mp4|webm";
const MEDIA_LINK_RE = new RegExp(
  `!?\\[(?:\\\\.|[^\\]\\\\\\n])*\\]\\((?:<([^<>\\n]+\\.(?:${MEDIA_EXT_PATTERN}))>|([^ \\t\\n()<>]+\\.(?:${MEDIA_EXT_PATTERN})))\\)`,
  "gi",
);
const ANGLE_MEDIA_RE = new RegExp(
  `<((?:file:///|/(?!/))[^<>\\n]+\\.(?:${MEDIA_EXT_PATTERN}))>`,
  "gi",
);
const BARE_MEDIA_RE = new RegExp(
  `(^|[^A-Za-z0-9_./:-])((?:file:///|/(?!/))[A-Za-z0-9._~@%+-]+(?:/[A-Za-z0-9._~@%+-]+)*\\.(?:${MEDIA_EXT_PATTERN}))(?=$|[\\s)\\]"'\`>,;!?]|:(?!\\d))`,
  "gi",
);
const STANDALONE_LINE_RE = new RegExp(
  `^[ \\t]*(?:` +
    "`([^`\\n]+)`" +
    `|<([^<>\\n]+)>|([^\\s<>]+))[ \\t]*$`,
);

function extOf(path) {
  if (typeof path !== "string") return "";
  const base = path.split("/").pop() || "";
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
}

function baseName(path, fallback = "attachment") {
  if (typeof path !== "string") return fallback;
  return path.split("/").pop() || fallback;
}

export function localAbsPath(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) return null;
  if (/^file:\/\/\//i.test(trimmed)) {
    try {
      const decoded = decodeURIComponent(trimmed.slice("file://".length));
      if (!decoded.startsWith("/") || decoded.startsWith("//") || /[\x00-\x1f\x7f]/.test(decoded)) return null;
      return decoded;
    } catch {
      return null;
    }
  }
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return null;
  return trimmed;
}

export function mediaKind(path) {
  const ext = extOf(path);
  if (!ext) return null;
  if (IMAGE_EXTS.has(ext)) return "image";
  if (AUDIO_EXTS.has(ext)) return "audio";
  if (VIDEO_EXTS.has(ext)) return "video";
  return null;
}

export function mediaKindForFile(file) {
  if (!file) return null;
  const byName = file.name ? mediaKind(file.name) : null;
  if (byName) return byName;
  const mime = typeof file.type === "string" ? file.type.split(";", 1)[0].trim().toLowerCase() : "";
  if (mime && MIME_TO_KIND[mime]) return MIME_TO_KIND[mime];
  return null;
}

export function imageUrl(path) {
  const abs = localAbsPath(path);
  if (!abs) return null;
  return `/image?path=${encodeURIComponent(abs)}`;
}

export function mediaUrl(path) {
  const abs = localAbsPath(path);
  if (!abs) return null;
  return `/media?path=${encodeURIComponent(abs)}`;
}

export function assetUrl(path, kind = mediaKind(path)) {
  if (kind === "image") return imageUrl(path);
  if (kind === "audio" || kind === "video") return mediaUrl(path);
  return null;
}

export function localMediaFromUrl(raw) {
  const path = localAbsPath(raw);
  if (!path) return null;
  const kind = mediaKind(path);
  if (!kind) return null;
  const url = assetUrl(path, kind);
  if (!url) return null;
  return {path, kind, url, name: baseName(path)};
}

export function extractPromptMedia(event = {}) {
  const seen = new Set();
  const items = [];
  const add = (raw, fallbackKind = null) => {
    const path = localAbsPath(raw);
    if (!path || seen.has(path)) return false;
    const kind = mediaKind(path) || fallbackKind;
    const url = assetUrl(path, kind);
    if (!kind || !url) return false;
    seen.add(path);
    items.push({path, kind, url, name: baseName(path)});
    return true;
  };

  for (const path of event.images || []) {
    if (typeof path === "string" && path.startsWith("/") && !path.startsWith("//")) {
      add(path, "image");
    }
  }
  for (const item of event.media || []) {
    if (typeof item === "string") add(item);
    else if (item && typeof item.path === "string") add(item.path, item.kind || null);
  }

  const raw = typeof event.text === "string" ? event.text : "";
  const afterLinks = raw.replace(MEDIA_LINK_RE, (match, angle, bare) => {
    const target = angle || bare;
    const info = localMediaFromUrl(target);
    if (!info) return match;
    add(info.path, info.kind);
    return "";
  });

  const keptLines = [];
  for (const line of afterLinks.split("\n")) {
    const standalone = STANDALONE_LINE_RE.exec(line);
    const candidate = standalone && (standalone[1] || standalone[2] || standalone[3]);
    const standaloneInfo = candidate ? localMediaFromUrl(candidate) : null;
    if (standaloneInfo) {
      add(standaloneInfo.path, standaloneInfo.kind);
      continue;
    }
    let m;
    ANGLE_MEDIA_RE.lastIndex = 0;
    const withoutAngles = line.replace(ANGLE_MEDIA_RE, (match, target) => {
      const info = localMediaFromUrl(target);
      if (info) add(info.path, info.kind);
      return " ";
    });
    BARE_MEDIA_RE.lastIndex = 0;
    while ((m = BARE_MEDIA_RE.exec(withoutAngles)) !== null) {
      const info = localMediaFromUrl(m[2]);
      if (info) add(info.path, info.kind);
    }
    keptLines.push(line);
  }

  const cleaned = keptLines.join("\n").replace(/[ \t]+\n/g, "\n").trim();
  return {items, paths: items.map(item => item.path), text: cleaned};
}

export function extractPromptImages(event) {
  return extractPromptMedia(event);
}

export function promptMediaSummary(items) {
  const counts = {image: 0, audio: 0, video: 0};
  for (const item of items || []) {
    if (item && item.kind in counts) counts[item.kind]++;
  }
  const parts = [];
  if (counts.image) parts.push(`${counts.image} image${counts.image > 1 ? "s" : ""}`);
  if (counts.audio) parts.push(`${counts.audio} audio`);
  if (counts.video) parts.push(`${counts.video} video${counts.video > 1 ? "s" : ""}`);
  return parts.join(", ");
}

export function normalizeAttachments(event) {
  const items = [];
  const compare = Array.isArray(event.compare) && event.compare.length === 2 ? event.compare : null;
  for (const item of event.attachments || []) {
    if (!item || typeof item.path !== "string") continue;
    const explicit = item.kind === "image" || item.kind === "audio" || item.kind === "video" ? item.kind : null;
    const inferred = mediaKind(item.path);
    const kind = explicit || ((!item.kind || item.kind === "file" || item.kind === "media") && inferred) || item.kind || "file";
    items.push({
      path: item.path,
      kind,
      alt: item.alt || baseName(item.path),
      url: assetUrl(item.path, kind),
    });
  }
  return {items, compare};
}

function contentTypeForFile(file) {
  if (file && typeof file.type === "string" && file.type.trim()) return file.type;
  const ext = file && file.name ? extOf(file.name) : "";
  return EXT_TO_MIME[ext] || "application/octet-stream";
}

export async function uploadMedia(file, {signal} = {}) {
  const limit = {image: 20, audio: 50, video: 100}[mediaKindForFile(file)];
  if (file.size > limit * 1024 * 1024) throw new Error(`${file.name} exceeds the ${limit} MiB limit.`);
  const response = await fetch("/upload", {
    method: "POST",
    headers: {"Content-Type": contentTypeForFile(file)},
    body: file,
    ...(signal ? {signal} : {}),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || !payload.path) {
    throw new Error(payload.error || `Upload failed (${response.status})`);
  }
  return {path: payload.path, url: payload.url || assetUrl(payload.path)};
}

export const uploadImage = uploadMedia;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

export function openLightbox(url, caption) {
  const box = document.getElementById("lightbox");
  if (!box || !url) return;
  const img = document.getElementById("lightbox-img");
  const cap = document.getElementById("lightbox-caption");
  img.src = url;
  img.alt = caption || "";
  cap.textContent = caption || "";
  cap.hidden = !caption;
  box.showModal();
}

export function initLightbox() {
  const box = document.getElementById("lightbox");
  if (!box) return;
  document.getElementById("lightbox-close").onclick = () => box.close();
  box.addEventListener("close", () => {
    if (!box.open) document.getElementById("lightbox-img").removeAttribute("src");
  });
}

export function imageThumb(url, caption) {
  const button = el("button", "thumb-btn");
  button.type = "button";
  button.title = caption || "View image";
  const img = document.createElement("img");
  img.className = "thumb-img";
  img.loading = "lazy";
  img.src = url;
  img.alt = caption || "";
  button.append(img);
  button.onclick = () => openLightbox(url, caption);
  return button;
}

export function mediaCard(url, kind, caption, {inline = false} = {}) {
  if (kind === "image") {
    const thumb = imageThumb(url, caption);
    if (!inline) return thumb;
    const wrap = el("span", "md-media md-media-image");
    wrap.append(thumb);
    if (caption) wrap.append(el("span", "media-caption", caption));
    return wrap;
  }
  const card = el(inline ? "span" : "figure", `${inline ? "md-media " : ""}attach-card media-card media-${kind}`);
  const player = document.createElement(kind === "video" ? "video" : "audio");
  player.controls = true;
  player.preload = "metadata";
  if (kind === "video") player.playsInline = true;
  player.src = url;
  if (caption) player.setAttribute("aria-label", caption);
  card.append(player);
  if (caption) card.append(el(inline ? "span" : "figcaption", inline ? "media-caption" : null, caption));
  return card;
}

function revokeBlob(item) {
  if (item && item.blob && item.url) {
    URL.revokeObjectURL(item.url);
    item.blob = false;
  }
}

function clipboardFiles(data) {
  if (!data) return [];
  const items = [...(data.items || [])];
  if (items.length) {
    return items.filter(item => item.kind === "file").map(item => item.getAsFile()).filter(Boolean);
  }
  return [...(data.files || [])].filter(Boolean);
}

function transferHasFiles(data) {
  if (!data) return false;
  if (data.types && [...data.types].includes("Files")) return true;
  return Boolean(data.files && data.files.length);
}

function transferFiles(data) {
  if (!data) return [];
  if (data.files && data.files.length) return [...data.files].filter(Boolean);
  return clipboardFiles(data);
}

export function makeTray({container, input, trigger, textarea, onChange, notice, upload = uploadMedia}) {
  const items = new Set();

  function discard(item) {
    items.delete(item);
    item.abort?.abort();
    revokeBlob(item);
    container.removeChild(item.chip);
  }

  function makeChip(item) {
    const chip = el("div", `attach-chip attach-${item.kind}${item.uploading ? " uploading" : ""}`);
    if (item.kind === "image") {
      const preview = document.createElement("img");
      preview.src = item.url;
      preview.alt = item.name;
      if (!item.uploading && item.path) {
        preview.onclick = () => openLightbox(item.url, item.name);
      }
      chip.append(preview);
    } else if (item.kind === "audio") {
      const name = el("span", "attach-name", item.name);
      name.title = item.name;
      const audio = document.createElement("audio");
      audio.controls = true;
      audio.preload = "metadata";
      audio.src = item.url;
      audio.setAttribute("aria-label", item.name);
      chip.append(name, audio);
    } else if (item.kind === "video") {
      const video = document.createElement("video");
      video.controls = true;
      video.playsInline = true;
      video.preload = "metadata";
      video.src = item.url;
      video.setAttribute("aria-label", item.name);
      const name = el("span", "attach-name", item.name);
      name.title = item.name;
      chip.append(video, name);
    }
    const remove = el("button", "attach-remove", "×");
    remove.type = "button";
    remove.setAttribute("aria-label", `Remove ${item.name}`);
    remove.onclick = () => {
      discard(item);
      onChange();
    };
    chip.append(remove);
    return chip;
  }

  async function addFiles(fileList) {
    const raw = [...(fileList || [])].filter(Boolean);
    const accepted = [];
    let rejected = 0;
    for (const file of raw) {
      const kind = mediaKindForFile(file);
      if (kind) accepted.push({file, kind});
      else rejected++;
    }
    if (rejected && notice) {
      notice("Unsupported file type (use PNG, JPEG, GIF, WebP, WAV, MP3, OGG, M4A, MP4, or WebM).");
    }
    if (!accepted.length) return;

    // Queue all entries before awaiting so uploading() stays true across the whole batch.
    const queued = accepted.map(({file, kind}) => {
      const previewUrl = URL.createObjectURL(file);
      const entry = {
        kind,
        url: previewUrl,
        blob: true,
        path: null,
        name: file.name || kind,
        uploading: true,
        abort: new AbortController(),
      };
      items.add(entry);
      entry.chip = makeChip(entry);
      container.append(entry.chip);
      return {file, entry};
    });
    onChange();

    for (const {file, entry} of queued) {
      if (!items.has(entry)) continue;
      try {
        const uploaded = await upload(file, {signal: entry.abort.signal});
        if (!items.has(entry)) continue;
        revokeBlob(entry);
        entry.url = uploaded.url || assetUrl(uploaded.path, mediaKind(uploaded.path) || entry.kind);
        entry.path = uploaded.path;
        entry.kind = mediaKind(uploaded.path) || entry.kind;
        entry.uploading = false;
        entry.abort = null;
        const chip = makeChip(entry);
        container.replaceChild(chip, entry.chip);
        entry.chip = chip;
      } catch (err) {
        if (!items.has(entry)) continue;
        discard(entry);
        if (err?.name !== "AbortError" && notice) notice(err.message || "Could not upload media.");
      }
      onChange();
    }
  }

  if (trigger && input) trigger.onclick = () => input.click();
  if (input) {
    input.onchange = () => {
      if (input.files && input.files.length) addFiles(input.files);
      input.value = "";
    };
  }
  if (textarea) {
    textarea.addEventListener("paste", event => {
      const pasted = clipboardFiles(event.clipboardData).filter(file => mediaKindForFile(file));
      if (!pasted.length) return;
      event.preventDefault();
      addFiles(pasted);
    });

    const dropZone = textarea.closest?.(".composer-card") || textarea.form || textarea;
    let dragDepth = 0;
    const clearDrag = () => {
      dragDepth = 0;
      dropZone.classList?.remove("drag-over");
    };
    dropZone.addEventListener("dragenter", event => {
      if (!transferHasFiles(event.dataTransfer)) return;
      event.preventDefault();
      dragDepth++;
      dropZone.classList?.add("drag-over");
    });
    dropZone.addEventListener("dragover", event => {
      if (!transferHasFiles(event.dataTransfer)) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
      dropZone.classList?.add("drag-over");
    });
    dropZone.addEventListener("dragleave", event => {
      if (!dragDepth) return;
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0 || (event.relatedTarget && !dropZone.contains?.(event.relatedTarget))) {
        clearDrag();
      }
    });
    dropZone.addEventListener("drop", event => {
      clearDrag();
      if (!transferHasFiles(event.dataTransfer)) return;
      event.preventDefault();
      const dropped = transferFiles(event.dataTransfer);
      if (dropped.length) addFiles(dropped);
    });
  }

  return {
    paths: () => [...items].filter(item => item.path).map(item => item.path),
    uploading: () => [...items].some(item => item.uploading),
    removeSent(paths) {
      for (const item of items) if (paths.includes(item.path)) discard(item);
      onChange();
    },
    clear() {
      for (const item of items) discard(item);
      onChange();
    },
  };
}
