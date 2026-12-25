import {projectOf, stateOf} from "./list.js";
import {titleOf} from "./entry.js";
import {el} from "./dom.js";

export function initCommands({rows, visit, inbox, latest}) {
  const dialog = document.getElementById("commands");
  const input = dialog.querySelector("input");
  const list = dialog.querySelector("ul");
  let all, choices, selected;

  // Each with the text a search matches, made once per opening.
  function commands() {
    const view = document.body.dataset.view;
    const items = [];
    const add = (name, run, detail = "") =>
      items.push({name, run, detail, text: (name + " " + detail).toLowerCase()});
    const click = id => () => document.getElementById(id).click();
    if (view !== "draft") add("New session", click("new"));
    if (view !== "list") {
      const prefix = view === "draft" ? "draft-" : "";
      add("Inbox", inbox);
      add("Choose model", click(prefix + "model"));
      add("Attach media", click(prefix + "attach"));
      add("Focus composer", () => document.getElementById(prefix + "message").focus());
    }
    if (view === "draft") add("Choose project", click("draft-project"));
    if (view === "thread") {
      add("Rename session", click("title"));
      add("Jump to latest", latest);
      if (!document.getElementById("next").hidden) add("Next that needs you", click("next"));
      const narrow = document.getElementById("narrow");
      if (!narrow.hidden) add(narrow.ariaPressed === "true" ? "Widen" : "Narrow to messages between agents", click("narrow"));
    }
    for (const row of [...rows.values()].sort((a, b) => b.last_time - a.last_time)) {
      add(titleOf(row), () => visit(row.id), projectOf(row) + " · " + stateOf(row)[0]);
    }
    return items;
  }

  function select(index) {
    list.children[selected]?.setAttribute("aria-selected", "false");
    selected = index;
    const option = list.children[index];
    if (!option) return;
    option.setAttribute("aria-selected", "true");
    input.setAttribute("aria-activedescendant", option.id);
    option.scrollIntoView({block: "nearest"});
  }

  function run(index) {
    const item = choices[index];
    if (!item) return;
    dialog.close();
    item.run();
  }

  function render() {
    const words = input.value.toLowerCase().trim().split(/\s+/);
    const found = all.filter(({text}) => words.every(word => text.includes(word)));
    choices = found.slice(0, 60);
    dialog.querySelector(".of").textContent = `${found.length}/${all.length}`;
    input.setAttribute("aria-expanded", String(choices.length > 0));
    input.removeAttribute("aria-activedescendant");
    list.replaceChildren(...choices.map(({name, detail}, index) => {
      const option = document.createElement("li");
      option.role = "option";
      option.id = "command-" + index;
      option.append(el("span", "", name));
      if (detail) option.append(el("small", "", detail));
      option.onclick = () => run(index);
      return option;
    }));
    dialog.querySelector("p").hidden = !!choices.length;
    select(0);
  }

  // Above the keyboard also where the page does not shrink for it (iOS).
  function dock() {
    const view = window.visualViewport;
    if (view) dialog.style.setProperty("--keyboard", `${Math.max(0, Math.round(innerHeight - view.height - view.offsetTop))}px`);
  }
  window.visualViewport?.addEventListener("resize", dock);
  window.visualViewport?.addEventListener("scroll", dock);

  function show() {
    if (dialog.open || document.querySelector(".sheet[open]")) return;
    dialog.showModal();
    input.value = "";
    input.focus();
    all = commands();
    render();
  }

  input.oninput = render;
  input.onkeydown = event => {
    if (event.isComposing) return;
    const key = event.key;
    if (key === "Enter") { event.preventDefault(); return run(selected); }
    const step = key === "ArrowDown" || (event.ctrlKey && key === "n") ? 1 :
      key === "ArrowUp" || (event.ctrlKey && key === "p") ? -1 : 0;
    if (!step || !choices.length) return;
    event.preventDefault();
    select((selected + step + choices.length) % choices.length);
  };
  document.querySelectorAll(".mx").forEach(button => button.onclick = show);
  dialog.querySelector("button").onclick = () => dialog.close();
  dialog.onclick = event => { if (event.target === dialog) dialog.close(); };
  addEventListener("keydown", event => {
    if (event.isComposing) return;
    if ((event.altKey && event.code === "KeyX" && !event.ctrlKey) ||
        ((event.ctrlKey || event.metaKey) && event.key === "k" && !event.target.matches("input, textarea"))) {
      event.preventDefault();
      show();
    } else if (dialog.open && event.ctrlKey && event.key === "g") {
      event.preventDefault();
      dialog.close();
    }
  });
}
