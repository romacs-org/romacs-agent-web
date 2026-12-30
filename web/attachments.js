import {makeTray} from "./images.js";
import {mediaKind} from "./media.js";

export function composerTray(prefix, onChange, notice) {
  const field = name => document.getElementById(prefix + name);
  return makeTray({
    container: field("attachments"), input: field("attach-file"), trigger: field("attach"),
    textarea: field("message"), onChange, notice,
  });
}

// agents/start only accepts a prompt. agents/send also takes native images.
export function messageParts(text, paths, nativeImages = true) {
  const images = [], links = [];
  for (const path of paths) {
    const image = mediaKind(path) === "image";
    if (image && nativeImages) images.push(path);
    else links.push(`${image ? "!" : ""}[Attachment](<${path}>)`);
  }
  if (links.length) text = [text, links.join("\n")].filter(Boolean).join("\n\n");
  return images.length ? {text, images} : {text};
}
