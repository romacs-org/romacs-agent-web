import {el} from "./dom.js";
// Media UI and upload effects: upload via POST /upload, inline/card players,
// composer attachment tray (picker/paste/drop), and full-size image lightbox.

import {assetUrl, contentTypeForFile, mediaKind, mediaKindForFile, uploadSizeError} from "./media.js";

export async function uploadMedia(file, {signal} = {}) {
  const sizeError = uploadSizeError(file);
  if (sizeError) throw new Error(sizeError);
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
