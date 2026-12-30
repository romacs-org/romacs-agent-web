import {notice} from "./notice.js";

export function copyButton(what, read) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "icon copy";
  button.title = "Copy " + what;
  button.setAttribute("aria-label", button.title);
  button.innerHTML = '<svg aria-hidden="true"><use href="#i-copy"/></svg>';
  button.onclick = async event => {
    event.stopPropagation();
    try {
      await navigator.clipboard.writeText(read());
      notice("Copied", {lasts: 1400});
    } catch {
      notice("Copy unavailable. Select the text and use Copy.");
    }
  };
  return button;
}

export async function pasteText(field, current, report) {
  const {value, selectionStart: start, selectionEnd: end} = field;
  let text;
  try {
    text = (await navigator.clipboard.readText()).replace(/\r\n?/g, "\n");
  } catch {
    return report("Clipboard unavailable. Use Paste in the message field.");
  }
  if (!current()) return;
  if (field.value !== value || field.selectionStart !== start || field.selectionEnd !== end) {
    return report("Message or selection changed. Tap Paste again.");
  }
  if (!text) return report("No text on the clipboard.");
  if (field.maxLength >= 0 && value.length - (end - start) + text.length > field.maxLength) {
    return report("Clipboard text exceeds the message limit.");
  }
  field.focus();
  if (document.activeElement !== field) return report("Focus the message field and use Paste.");
  // Native insertion participates in the browser's undo history.
  if (!document.execCommand?.("insertText", false, text)) {
    field.setRangeText(text, start, end, "end");
    field.dispatchEvent(new Event("input", {bubbles: true}));
  }
}
