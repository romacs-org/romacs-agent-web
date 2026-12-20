import {el} from "./dom.js";

// Match the composer's complete word at point, keeping UTF-16 offsets local.
export function completionToken(value, end, directory) {
  if (end < value.length && !/[ \t\n]/.test(value[end])) return null;
  let start = end;
  while (start && !/[ \t\n]/.test(value[start - 1])) {
    start--;
    if (end - start > 1024) return null;
  }
  // Only an accepted directory can extend the current word across spaces.
  const slashEnd = directory && directory.start + directory.text.length;
  const continuing = directory && start <= slashEnd && slashEnd <= end &&
    value.startsWith(directory.text, directory.start);
  if (continuing) start = directory.start;
  const word = value.slice(start, end);
  if (!word || [...word].length > 512) return null;
  const trigger = word[0], query = word.slice(1);
  const params = {trigger, query};
  if (trigger === "/") {
    if ((start && value[start - 1] !== "\n") || !/^[\p{L}\p{N}-]*$/u.test(query)) return null;
    const before = value.slice(0, start);
    Object.assign(params, {
      lineStart: true, atStart: !/[^ \t\r\n]/.test(before), atEnd: !/[^ \t\r\n]/.test(value.slice(end)),
      hasDirective: /^\/(?:contact |settle[ \t]*$)/m.test(before),
    });
  } else if (trigger === "$") {
    if (query && !/^[\p{L}\p{N}_][\p{L}\p{N}_.:-]*$/u.test(query)) return null;
  } else if (trigger === "#") {
    if (!/^[\p{L}\p{N}_-]*$/u.test(query)) return null;
  } else if (trigger !== "@") return null;
  const token = {start, end, params};
  if (continuing) token.directory = directory;
  return token;
}

export function completionParams(context, token) {
  const {pickers, hasNativeImages, appendsText, ...target} = context;
  return {...(token.params.trigger === "/" ? context : target), ...token.params};
}

export function initCompletion({input, client, context, picker, skill, notice}) {
  const menu = el("div", "completion");
  const list = el("div"), status = el("div", "completion-status");
  list.id = input.id + "-options";
  list.role = "listbox";
  list.setAttribute("aria-label", "Completions");
  status.role = "status";
  menu.append(list, status);
  menu.hidden = true;
  input.before(menu);
  input.setAttribute("aria-controls", list.id);
  input.setAttribute("aria-autocomplete", "list");
  menu.onmousedown = event => event.preventDefault();

  const inserted = new Event("input", {bubbles: true});
  let active, timer, selected;
  function invalidate() {
    clearTimeout(timer);
    active = null;
    menu.hidden = true;
    list.removeAttribute("aria-busy");
    list.replaceChildren();
    status.textContent = "";
    input.removeAttribute("aria-activedescendant");
  }

  function current(state) {
    if (state !== active) return false;
    if (input.value === state.value && input.selectionStart === state.end &&
        input.selectionEnd === state.end && JSON.stringify(context()) === state.key) return true;
    invalidate();
    return false;
  }

  function select(index, reveal = true) {
    const rows = list.children;
    if (rows[selected]) rows[selected].ariaSelected = "false";
    selected = (index + rows.length) % rows.length;
    const row = rows[selected];
    row.ariaSelected = "true";
    input.setAttribute("aria-activedescendant", row.id);
    if (reveal) {
      const top = row.getBoundingClientRect().top - menu.getBoundingClientRect().top - menu.clientTop;
      if (top < 0) menu.scrollTop += top;
      else if (top + row.offsetHeight > menu.clientHeight) menu.scrollTop += top + row.offsetHeight - menu.clientHeight;
    }
  }

  function render(state, items, message) {
    const previous = state.items?.[selected]?.text;
    state.items = items;
    list.removeAttribute("aria-busy");
    list.replaceChildren(...items.map((item, index) => {
      const row = el("div", "completion-row");
      row.id = list.id + "-" + index;
      row.role = "option";
      row.append(el("span", "", item.text), el("span", "", item.description));
      row.onclick = () => accept(state, item);
      return row;
    }));
    status.textContent = message;
    menu.hidden = !items.length && !message;
    if (previous === undefined) menu.scrollTop = 0;
    if (items.length) {
      const next = Math.max(0, items.findIndex(item => item.text === previous));
      select(next, previous !== undefined && next !== selected);
    } else input.removeAttribute("aria-activedescendant");
  }

  async function request(state, action = {}, delay = 150) {
    if (!current(state)) return;
    try {
      const remaining = state.deadline - Date.now();
      if (remaining <= 0) {
        render(state, state.items || [], "Completion timed out");
        return;
      }
      const reply = await client.request("agents/complete", {...state.params, ...action}, Math.min(5000, remaining));
      if (!current(state)) return;
      if (action.resolve) {
        if (typeof reply.insert !== "string") throw new Error(reply.error || "Reference expired");
        replace(state, reply.insert, true);
        return;
      }
      const pending = reply.pending && !reply.error;
      render(state, reply.items || [], reply.error || (pending ? "Searching…" : ""));
      if (pending) timer = setTimeout(() => request(state, {}, Math.min(1200, delay * 2)), delay);
    } catch (error) {
      if (!current(state)) return;
      invalidate();
      notice(`Completion failed: ${error.message}`);
    }
  }

  function begin(fetch = false, directory = active?.directory) {
    if (input.selectionStart !== input.selectionEnd) return invalidate();
    const token = completionToken(input.value, input.selectionEnd, directory);
    const scope = token && context();
    if (!scope) return invalidate();
    const state = {...token, value: input.value, params: completionParams(scope, token),
      key: JSON.stringify(scope), deadline: Date.now() + 15000};
    if (list.childElementCount && active?.start === state.start && active.params.trigger === state.params.trigger &&
        active.key === state.key) {
      // Keep the previous rows painted, but only the new state can accept a choice.
      clearTimeout(timer);
      status.textContent = "";
      list.setAttribute("aria-busy", "true");
      input.removeAttribute("aria-activedescendant");
    } else invalidate();
    active = state;
    if (fetch) request(state, {fetch: true});
    else timer = setTimeout(() => request(state), 100);
  }

  function replace({start, end, value}, text, space) {
    invalidate();
    if (space && (end === value.length || value[end] === " ")) {
      if (value[end] === " ") end++;
      text += " ";
    }
    if (input.maxLength >= 0 && value.length - (end - start) + text.length > input.maxLength) {
      notice("Completion exceeds the message limit");
      return false;
    }
    input.setRangeText(text, start, end, "end");
    input.dispatchEvent(inserted);
    return true;
  }

  function accept(state, item) {
    if (!current(state) || !state.items.includes(item)) return;
    if (item.picker && state.params.pickers?.includes(item.picker)) {
      replace(state, "", false);
      picker(item.picker);
    } else if (item.fetch && state.params.trigger === "#") {
      replace(state, "#", false);
      begin(true);
    } else if (item.ref && state.params.trigger === "@") {
      invalidate();
      active = {...state, items: [], deadline: Date.now() + 5000};
      request(active, {resolve: item.ref});
    } else if (!item.picker) {
      const directory = item.text.startsWith("@") && item.text.endsWith("/");
      if (!replace(state, item.text, !directory)) return;
      if (state.params.trigger === "$") skill?.(item.text);
      if (directory) begin(false, {start: state.start, text: item.text});
    }
  }

  input.addEventListener("input", event => {
    if (event === inserted) return;
    if (event.isComposing) invalidate();
    else begin();
  });
  input.addEventListener("compositionstart", invalidate);
  input.addEventListener("compositionend", () => begin());
  input.addEventListener("blur", invalidate);
  input.addEventListener("selectionchange", () => { if (active) current(active); });
  input.addEventListener("keydown", event => {
    if (!active || event.isComposing || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey ||
        !current(active)) return;
    const key = event.key;
    if (key === "Escape") invalidate();
    else if (!active.items?.length) return;
    else if (key === "ArrowDown" || key === "ArrowUp") select(selected + (key === "ArrowDown" ? 1 : -1));
    else if (key === "Tab" || key === "Enter") accept(active, active.items[selected]);
    else return;
    event.preventDefault();
  });
  return invalidate;
}
