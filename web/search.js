// The board's search from the keyboard, as in Romacs: `/' filters while you
// type, Enter goes to the results, C-s starts a search or takes its next
// match, and Escape or C-g quits it back to where you were.

const STOPS = ".row-body, button.row-title, .show-more";
const plain = event => !event.ctrlKey && !event.altKey && !event.metaKey;
// By its place on the keyboard when the layout is not a Latin one.
const ctrl = (event, letter) =>
  event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey &&
  (event.key.toLowerCase() === letter || (event.key > "\x7f" && event.code === "Key" + letter.toUpperCase()));

// FIELD filters the rows in LIST. SEARCH takes the new text; PAINT draws
// its results at once, for a key that goes to them.
export function initSearch({field, list, search, paint}) {
  let from = null;   // what had the focus before the search, and its row

  const available = () => field.checkVisibility() && !document.querySelector("dialog[open]");

  // A result is part of the search, not where it began.
  function remember() {
    const node = document.activeElement;
    if (node === field || (field.value && list.contains(node))) return;
    from = {node, id: node.closest(".row")?.dataset.id};
  }

  function start() {
    remember();
    field.focus();
    field.select();
  }

  function quit() {
    field.value = "";
    search("");
    document.activeElement.blur();
    paint();
    // The search may have replaced the row it began at.
    const node = from?.node.isConnected ? from.node
      : from?.id && [...list.querySelectorAll(STOPS)].find(stop => stop.closest(".row")?.dataset.id === from.id);
    node?.focus();
    from = null;
  }

  function move(by) {
    paint();
    const stops = [...list.querySelectorAll(STOPS)];
    const at = document.activeElement.closest(".row, .show-more");
    const next = stops.findIndex(stop => at?.contains(stop)) + by;
    if (next < 0) start();
    else stops[Math.min(next, stops.length - 1)]?.focus();
  }

  function step(event) {
    if ((plain(event) && event.key === "ArrowDown") || ctrl(event, "n")) return 1;
    if ((plain(event) && event.key === "ArrowUp") || ctrl(event, "p")) return -1;
    return field.value && ctrl(event, "s") ? 1 : 0;
  }

  // Whether the key was the search's.
  function handle(event) {
    const typing = event.target === field, inList = list.contains(event.target);
    if (typing || inList) {
      const by = typing && plain(event) && event.key === "Enter" ? 1 : step(event);
      if (by) { if (by > 0 || inList) move(by); return true; }
    }
    if ((typing || (field.value && (inList || event.target === document.body)))
        && (event.key === "Escape" || ctrl(event, "g"))) {
      quit();
      return true;
    }
    if (ctrl(event, "s") || (plain(event) && event.key === "/" && !event.target.closest("input, textarea, select"))) {
      start();
      return true;
    }
    return false;
  }

  field.form.addEventListener("pointerdown", remember);
  field.addEventListener("input", () => search(field.value));
  field.form.addEventListener("submit", event => event.preventDefault());
  addEventListener("keydown", event => {
    if (event.isComposing || event.defaultPrevented || !available()) return;
    if (handle(event)) event.preventDefault();
  });
}
