import {notice} from "./notice.js";

const REPLY = ".entry.text > .body";

export function quoteMarkdown(text) {
  const body = text.replace(/\r\n?/g, "\n").replace(/^\s*\n|\s+$/g, "");
  return body ? body.split("\n").map(line => line.trim() ? `> ${line}` : ">").join("\n") : "";
}

// The text of a selection lying inside one assistant reply under root, else "".
export function selectedReply(selection, root) {
  if (!selection || selection.isCollapsed || !selection.rangeCount) return "";
  let node = selection.getRangeAt(0).commonAncestorContainer;
  if (node.nodeType !== 1) node = node.parentElement;
  const reply = node && node.closest(REPLY);
  return reply && root.contains(reply) ? selection.toString() : "";
}

// Inserts quote as its own paragraph at field's selection, replacing only the
// selected text.  Returns an error message, or "" once inserted.
export function insertQuote(field, quote) {
  const {value, selectionStart: start, selectionEnd: end} = field;
  const before = value.slice(0, start), after = value.slice(end);
  const lead = !before || before.endsWith("\n\n") ? "" : before.endsWith("\n") ? "\n" : "\n\n";
  const text = lead + quote + (after.startsWith("\n") ? "\n" : "\n\n");
  if (field.maxLength >= 0 && value.length - (end - start) + text.length > field.maxLength) {
    return "Quote exceeds the message limit.";
  }
  field.focus();
  field.setSelectionRange(start, end);
  // Native insertion joins the undo history and fires input itself.
  if (document.activeElement !== field || !document.execCommand?.("insertText", false, text)) {
    field.setRangeText(text, start, end, "end");
    field.dispatchEvent(new Event("input", {bubbles: true}));
  }
  return "";
}

export function initQuote({
  root = document.getElementById("events"),
  field = document.getElementById("message"),
  button = document.getElementById("quote"),
} = {}) {
  let text = "", pressing = false, caret = null;
  // Selecting a reply can reset the browser's textarea selection to zero.
  function rememberCaret() {
    if (selectedReply(document.getSelection(), root)) return;
    caret = {value: field.value, start: field.selectionStart, end: field.selectionEnd};
  }
  for (const type of ["input", "selectionchange", "keyup", "pointerup"]) {
    field.addEventListener(type, rememberCaret);
  }
  const show = () => { button.hidden = !text; };

  // Tapping the button may collapse the selection on touch screens before
  // click fires, so the text is kept from the last selection change.
  document.addEventListener("selectionchange", () => {
    if (pressing) return;
    text = selectedReply(document.getSelection(), root);
    show();
  });
  button.addEventListener("pointerdown", () => { pressing = true; });
  button.addEventListener("mousedown", event => event.preventDefault());
  for (const type of ["pointerup", "pointercancel"]) {
    button.addEventListener(type, () => setTimeout(() => { pressing = false; }));
  }
  button.addEventListener("click", event => {
    event.preventDefault();
    pressing = false;
    const quote = quoteMarkdown(text);
    if (!quote || document.body.dataset.view !== "thread") return clear();
    if (caret?.value === field.value) field.setSelectionRange(caret.start, caret.end);
    const error = insertQuote(field, quote);
    if (error) return notice(error);
    clear();
  });

  // Navigation re-renders the log or leaves the thread: drop what was picked.
  function clear() {
    pressing = false;
    if (!text) return;   // reading the selection would lay the page out
    text = "";
    show();
    const selection = document.getSelection();
    if (selection && selection.rangeCount && root.contains(selection.getRangeAt(0).commonAncestorContainer)) {
      selection.removeAllRanges();
    }
  }
  new MutationObserver(() => { caret = null; clear(); }).observe(document.body, {attributes: true, attributeFilter: ["data-view"]});
  addEventListener("popstate", clear);
  return {clear};
}
