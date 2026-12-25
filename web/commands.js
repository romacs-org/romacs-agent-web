import {kindOf, needsYou, projectLabels, projectOf, stateOf} from "./list.js";
import {titleOf, whyOf} from "./entry.js";
import {hueOf} from "./hues.js";
import {el} from "./dom.js";

export function initCommands({rows, visit, isUnread, current, inbox, latest}) {
  const dialog = document.getElementById("commands");
  const input = dialog.querySelector("input");
  const list = dialog.querySelector("ul");
  let all, choices, selected;

  // Each with the text a search matches, made once per opening.
  function commands() {
    const view = document.body.dataset.view;
    const items = [];
    const add = (name, act, {project = "", why = "", also = "", needs = null, onPage = false} = {}) =>
      items.push({name, run: act, project, why, needs, onPage, text: `${name} ${project} ${why} ${also}`.toLowerCase()});
    const onPage = {onPage: true};
    const click = id => () => document.getElementById(id)?.click();   // it may have left since
    if (view !== "draft") add("New session", click("new"), {onPage: document.getElementById("new").checkVisibility()});
    if (view !== "list") {
      const prefix = view === "draft" ? "draft-" : "";
      add("Inbox", inbox, onPage);
      add("Choose model", click(prefix + "model"), onPage);
      add("Attach media", click(prefix + "attach"), onPage);
      const message = document.getElementById(prefix + "message");
      if (message.checkVisibility()) add("Focus composer", () => message.focus(), onPage);
    }
    if (view === "list") {
      const sweep = document.getElementById("settle-finished"), settled = document.getElementById("settled");
      if (!settled.hidden) add(settled.textContent.startsWith("Settled") ? "Show settled" : "Inbox", click("settled"), {onPage: settled.checkVisibility()});
      if (sweep) add(`${sweep.textContent} finished`, click("settle-finished"));
    }
    if (view === "draft") add("Choose project", click("draft-project"), onPage);
    if (view === "thread") {
      add("Rename session", click("title"));
      const settle = document.getElementById("settle"), does = settle.title;
      // The session may have asked for something, or been settled, since.
      if (!settle.hidden) add(does, () => { if (!settle.hidden && settle.title === does) settle.click(); }, onPage);
      add("Jump to latest", latest);
      if (!document.getElementById("next").hidden) add("Next that needs you", click("next"), onPage);
      const narrow = document.getElementById("narrow");
      if (!narrow.hidden) add(narrow.ariaPressed === "true" ? "Widen" : "Messages between agents", click("narrow"), {onPage: narrow.checkVisibility()});
    }
    const sessions = [...rows.values()], labels = projectLabels(sessions), waiting = new Set(needsYou(sessions, isUnread));
    const recent = sessions.filter(row => !waiting.has(row)).sort((a, b) => b.last_time - a.last_time);
    const paths = new Map();   // thousands of sessions share far fewer directories
    const here = view === "thread" && current();
    for (const row of [...waiting, ...recent]) {
      if (row.id === here) continue;
      if (!paths.has(row.cwd)) paths.set(row.cwd, projectOf(row));
      const path = paths.get(row.cwd), needs = waiting.has(row), state = stateOf(row)[0];
      const why = row.key !== "working" && whyOf(row, {unread: isUnread(row)}) || state.toLowerCase();
      add(titleOf(row), () => visit(row.id), {needs: needs && kindOf(row), project: labels.get(path), why, also: `${path} · ${state}`});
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

  // Before you type, what has a button on the page (ONPAGE) is left out.
  function offered() {
    const found = all.filter(item => !item.onPage);
    return found.length ? found : all;
  }

  const groupOf = ({needs}) => needs == null ? "Commands" : needs ? "Needs you" : "Sessions";

  function render() {
    const words = input.value.toLowerCase().trim().split(/\s+/);
    const found = words[0] ? all.filter(({text}) => words.every(word => text.includes(word))) : offered();
    choices = found.slice(0, 60);
    dialog.querySelector(".of").textContent = words[0] ? `${found.length}/${all.length}` : String(found.length);
    input.setAttribute("aria-expanded", String(choices.length > 0));
    input.removeAttribute("aria-activedescendant");
    list.replaceChildren(...choices.map((item, index) => {
      const {name, project, why, needs} = item, group = groupOf(item);
      const option = document.createElement("li");
      option.role = "option";
      option.id = "command-" + index;
      if (!index || group !== groupOf(choices[index - 1])) option.dataset.group = group;
      option.append(el("span", "", name));
      option.classList.toggle("session", needs != null);
      const about = el("small");
      if (needs) about.dataset.needs = needs;
      if (project) {
        const where = el("span", "", project);
        where.dataset.hue = hueOf(project);
        about.append(where);
        if (why) about.append(el("i", "", " · "), el(needs ? "b" : "i", "", why));
      }
      option.append(about);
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
    all = commands();   // it asks what is visible, so before the page changes
    dialog.showModal();
    input.value = "";
    input.focus();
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
