// Pure media classification, path/URL encoding, prompt extraction, and
// attachment normalization for images (PNG/JPEG/WebP/GIF via /image?path=)
// and audio/video (WAV/MP3/OGG/M4A/MP4/WebM via /media?path=).

const EXT_TO_KIND = new Map([
  ["png", "image"],
  ["jpg", "image"],
  ["jpeg", "image"],
  ["webp", "image"],
  ["gif", "image"],
  ["wav", "audio"],
  ["mp3", "audio"],
  ["ogg", "audio"],
  ["m4a", "audio"],
  ["mp4", "video"],
  ["webm", "video"],
]);

const EXT_TO_MIME = new Map([
  ["png", "image/png"],
  ["jpg", "image/jpeg"],
  ["jpeg", "image/jpeg"],
  ["webp", "image/webp"],
  ["gif", "image/gif"],
  ["wav", "audio/wav"],
  ["mp3", "audio/mpeg"],
  ["ogg", "audio/ogg"],
  ["m4a", "audio/mp4"],
  ["mp4", "video/mp4"],
  ["webm", "video/webm"],
]);

const MIME_TO_KIND = new Map([
  ["image/png", "image"],
  ["image/jpeg", "image"],
  ["image/webp", "image"],
  ["image/gif", "image"],
  ["audio/wav", "audio"],
  ["audio/x-wav", "audio"],
  ["audio/wave", "audio"],
  ["audio/vnd.wave", "audio"],
  ["audio/mpeg", "audio"],
  ["audio/mp3", "audio"],
  ["audio/ogg", "audio"],
  ["application/ogg", "audio"],
  ["audio/mp4", "audio"],
  ["audio/x-m4a", "audio"],
  ["audio/m4a", "audio"],
  ["video/mp4", "video"],
  ["video/webm", "video"],
  ["audio/webm", "video"],
]);

const UPLOAD_LIMIT_MIB = {image: 20, audio: 50, video: 100};
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const FILE_URL_RE = /^file:\/\/\//i;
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

function baseSegment(path) {
  if (typeof path !== "string") return "";
  const slash = path.lastIndexOf("/");
  return slash >= 0 ? path.slice(slash + 1) : path;
}

function extOf(path) {
  const base = baseSegment(path);
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
}

function baseName(path, fallback = "attachment") {
  return baseSegment(path) || fallback;
}

function encodedAssetUrl(abs, kind) {
  if (kind === "image") return `/image?path=${encodeURIComponent(abs)}`;
  if (kind === "audio" || kind === "video") return `/media?path=${encodeURIComponent(abs)}`;
  return null;
}

export function localAbsPath(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_CHARS_RE.test(trimmed)) return null;
  if (FILE_URL_RE.test(trimmed)) {
    try {
      const decoded = decodeURIComponent(trimmed.slice("file://".length));
      if (!decoded.startsWith("/") || decoded.startsWith("//") || CONTROL_CHARS_RE.test(decoded)) return null;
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
  return ext ? EXT_TO_KIND.get(ext) || null : null;
}

export function mediaKindForFile(file) {
  if (!file) return null;
  const byName = file.name ? mediaKind(file.name) : null;
  if (byName) return byName;
  const mime = typeof file.type === "string" ? file.type.split(";", 1)[0].trim().toLowerCase() : "";
  return mime ? MIME_TO_KIND.get(mime) || null : null;
}

export function contentTypeForFile(file) {
  if (file && typeof file.type === "string" && file.type.trim()) return file.type;
  const ext = file && file.name ? extOf(file.name) : "";
  return (ext && EXT_TO_MIME.get(ext)) || "application/octet-stream";
}

export function uploadSizeError(file) {
  const limit = UPLOAD_LIMIT_MIB[mediaKindForFile(file)];
  if (limit && file && file.size > limit * 1024 * 1024) {
    return `${file.name} exceeds the ${limit} MiB limit.`;
  }
  return null;
}

export function imageUrl(path) {
  const abs = localAbsPath(path);
  return abs ? `/image?path=${encodeURIComponent(abs)}` : null;
}

export function mediaUrl(path) {
  const abs = localAbsPath(path);
  return abs ? `/media?path=${encodeURIComponent(abs)}` : null;
}

export function assetUrl(path, kind = mediaKind(path)) {
  const abs = localAbsPath(path);
  return abs ? encodedAssetUrl(abs, kind) : null;
}

export function localMediaFromUrl(raw) {
  const path = localAbsPath(raw);
  const kind = path ? mediaKind(path) : null;
  const url = kind ? encodedAssetUrl(path, kind) : null;
  return url ? {path, kind, url, name: baseName(path)} : null;
}

function addPromptMedia(items, seen, raw, fallbackKind = null) {
  const path = localAbsPath(raw);
  if (!path || seen.has(path)) return false;
  const kind = mediaKind(path) || fallbackKind;
  const url = kind ? encodedAssetUrl(path, kind) : null;
  if (!url) return false;
  seen.add(path);
  items.push({path, kind, url, name: baseName(path)});
  return true;
}

function collectExplicitMedia(event, items, seen) {
  for (const path of event.images || []) {
    if (typeof path === "string" && path.startsWith("/") && !path.startsWith("//")) {
      addPromptMedia(items, seen, path, "image");
    }
  }
  for (const item of event.media || []) {
    if (typeof item === "string") addPromptMedia(items, seen, item);
    else if (item && typeof item.path === "string") addPromptMedia(items, seen, item.path, item.kind || null);
  }
}

function scanInlineMedia(line, items, seen) {
  const withoutAngles = line.replace(ANGLE_MEDIA_RE, (_match, target) => {
    const info = localMediaFromUrl(target);
    if (info) addPromptMedia(items, seen, info.path, info.kind);
    return " ";
  });
  BARE_MEDIA_RE.lastIndex = 0;
  let m;
  while ((m = BARE_MEDIA_RE.exec(withoutAngles)) !== null) {
    const info = localMediaFromUrl(m[2]);
    if (info) addPromptMedia(items, seen, info.path, info.kind);
  }
}

function extractTextMedia(raw, items, seen) {
  if (!raw) return "";
  if (!raw.includes("/")) return raw.replace(/[ \t]+\n/g, "\n").trim();

  const afterLinks = raw.replace(MEDIA_LINK_RE, (match, angle, bare) => {
    const info = localMediaFromUrl(angle || bare);
    if (!info) return match;
    addPromptMedia(items, seen, info.path, info.kind);
    return "";
  });

  const keptLines = [];
  for (const line of afterLinks.split("\n")) {
    if (line.includes("/")) {
      const standalone = STANDALONE_LINE_RE.exec(line);
      const candidate = standalone && (standalone[1] || standalone[2] || standalone[3]);
      const standaloneInfo = candidate ? localMediaFromUrl(candidate) : null;
      if (standaloneInfo) {
        addPromptMedia(items, seen, standaloneInfo.path, standaloneInfo.kind);
        continue;
      }
      scanInlineMedia(line, items, seen);
    }
    keptLines.push(line);
  }
  return keptLines.join("\n").replace(/[ \t]+\n/g, "\n").trim();
}

export function extractPromptMedia(event = {}) {
  const seen = new Set();
  const items = [];
  collectExplicitMedia(event, items, seen);
  const text = extractTextMedia(typeof event.text === "string" ? event.text : "", items, seen);
  return {items, paths: items.map(item => item.path), text};
}

export function promptMediaSummary(items) {
  const counts = {image: 0, audio: 0, video: 0};
  for (const item of items || []) {
    if (item && Object.hasOwn(counts, item.kind)) counts[item.kind]++;
  }
  const parts = [];
  if (counts.image) parts.push(`${counts.image} image${counts.image > 1 ? "s" : ""}`);
  if (counts.audio) parts.push(`${counts.audio} audio`);
  if (counts.video) parts.push(`${counts.video} video${counts.video > 1 ? "s" : ""}`);
  return parts.join(", ");
}

export function normalizeAttachments(event = {}) {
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
