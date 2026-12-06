// Image attachment helpers: pure path extraction/URL encoding, upload via
// POST /upload, composer attachment tray, and full-size lightbox viewer.

const IMAGE_LINK_RE = /!?\[(?:\\.|[^\]\\\n])*\]\((?:<([^<>\n]+\.(?:png|jpe?g|webp|gif))>|([^ \t\n()<>]+\.(?:png|jpe?g|webp|gif)))\)/gi;

export function imageUrl(path) {
  if (typeof path !== "string" || !path.startsWith("/")) return null;
  return `/image?path=${encodeURIComponent(path)}`;
}

export function extractPromptImages(event) {
  const seen = new Set();
  const paths = [];
  const add = path => {
    if (typeof path !== "string" || !path.startsWith("/") || seen.has(path)) return;
    seen.add(path);
    paths.push(path);
  };
  for (const path of event.images || []) add(path);
  const raw = event.text || "";
  const cleaned = raw.replace(IMAGE_LINK_RE, (match, angle, bare) => {
    const target = angle || bare;
    if (!target || !target.startsWith("/")) return match;
    add(target);
    return "";
  }).replace(/[ \t]+\n/g, "\n").trim();
  return {paths, text: cleaned};
}

export function normalizeAttachments(event) {
  const items = [];
  const compare = Array.isArray(event.compare) && event.compare.length === 2 ? event.compare : null;
  for (const item of event.attachments || []) {
    if (!item || typeof item.path !== "string") continue;
    items.push({
      path: item.path,
      kind: item.kind || "file",
      alt: item.alt || item.path.split("/").pop() || "attachment",
      url: item.kind === "image" ? imageUrl(item.path) : null,
    });
  }
  return {items, compare};
}

export async function uploadImage(file) {
  const response = await fetch("/upload", {
    method: "POST",
    headers: {"Content-Type": file.type || "application/octet-stream"},
    body: file,
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || !payload.path) {
    throw new Error(payload.error || `Upload failed (${response.status})`);
  }
  return {path: payload.path, url: payload.url || imageUrl(payload.path)};
}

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
  box.hidden = false;
}

export function initLightbox() {
  const box = document.getElementById("lightbox");
  if (!box) return;
  const close = () => {
    box.hidden = true;
    const img = document.getElementById("lightbox-img");
    if (img) img.removeAttribute("src");
  };
  box.addEventListener("click", event => {
    if (event.target === box || event.target.closest("#lightbox-close")) close();
  });
  addEventListener("keydown", event => {
    if (event.key === "Escape" && !box.hidden) close();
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

export function makeTray({container, input, trigger, textarea, onChange, notice}) {
  let items = [];  // [{id, url, path, name, uploading}]
  let seq = 0;

  function draw() {
    container.replaceChildren(...items.map(item => {
      const chip = el("div", `attach-chip${item.uploading ? " uploading" : ""}`);
      const preview = document.createElement("img");
      preview.src = item.url;
      preview.alt = item.name;
      if (!item.uploading && item.path) {
        preview.onclick = () => openLightbox(item.url, item.name);
      }
      const remove = el("button", "attach-remove", "×");
      remove.type = "button";
      remove.setAttribute("aria-label", `Remove ${item.name}`);
      remove.onclick = () => {
        if (item.blob) URL.revokeObjectURL(item.url);
        items = items.filter(each => each.id !== item.id);
        draw();
      };
      chip.append(preview, remove);
      return chip;
    }));
    onChange();
  }

  async function addFiles(fileList) {
    const files = [...fileList].filter(file => file && (!file.type || file.type.startsWith("image/")));
    for (const file of files) {
      const id = ++seq;
      const previewUrl = URL.createObjectURL(file);
      const entry = {id, url: previewUrl, blob: true, path: null, name: file.name || "image", uploading: true};
      items = [...items, entry];
      draw();
      try {
        const uploaded = await uploadImage(file);
        if (!items.some(each => each.id === id)) { URL.revokeObjectURL(previewUrl); continue; }
        URL.revokeObjectURL(previewUrl);
        entry.url = uploaded.url;
        entry.blob = false;
        entry.path = uploaded.path;
        entry.uploading = false;
        draw();
      } catch (err) {
        URL.revokeObjectURL(previewUrl);
        items = items.filter(each => each.id !== id);
        notice(err.message || "Could not upload image.");
        draw();
      }
    }
  }

  trigger.onclick = () => input.click();
  input.onchange = () => {
    if (input.files && input.files.length) addFiles(input.files);
    input.value = "";
  };
  textarea.addEventListener("paste", event => {
    const pasted = [...(event.clipboardData?.items || [])]
      .filter(item => item.kind === "file" && item.type.startsWith("image/"))
      .map(item => item.getAsFile())
      .filter(Boolean);
    if (!pasted.length) return;
    event.preventDefault();
    addFiles(pasted);
  });

  return {
    paths: () => items.filter(item => item.path).map(item => item.path),
    uploading: () => items.some(item => item.uploading),
    clear() {
      for (const item of items) if (item.blob) URL.revokeObjectURL(item.url);
      items = [];
      draw();
    },
  };
}
