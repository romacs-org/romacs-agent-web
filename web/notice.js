import {el} from "./dom.js";

let noticeTimer = 0;
const clear = () => document.getElementById("notice").replaceChildren();

// Say TEXT for some milliseconds; ACTION, [label, fn], is offered beside it.
export function notice(text, {action, lasts = 6000} = {}) {
  const node = document.getElementById("notice");
  (document.querySelector(".sheet[open]") || document.body).append(node);
  node.replaceChildren(text);
  if (action) {
    const [label, act] = action, button = el("button", "link", label);
    button.onclick = () => { clear(); act(); };
    node.append(button);
  }
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(clear, lasts);
}
