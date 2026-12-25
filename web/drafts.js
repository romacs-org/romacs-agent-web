// Unsent composer text, per conversation (ID) and for the new chat (null),
// kept in this device's storage so a refresh or a crash loses nothing.  The
// new chat also keeps its project and model choice.  When storage fails
// (private mode, quota) drafts live in memory for this page.

const PREFIX = "romacs-draft:";
const NEW = "new";
const CHOICE = "romacs-draft-choice";
const memory = new Map();

const keyOf = id => PREFIX + (id == null ? NEW : `id:${id}`);

function stored(key) {
  try { return globalThis.localStorage.getItem(key); }
  catch { return null; }
}

function store(key, value) {
  try {
    if (value == null) globalThis.localStorage.removeItem(key);
    else globalThis.localStorage.setItem(key, value);
    return true;
  } catch {
    // Do not let an older stored draft come back after a refresh.
    try { globalThis.localStorage.removeItem(key); }
    catch { /* Storage takes nothing at all. */ }
    return false;
  }
}

function get(key) {
  return memory.has(key) ? memory.get(key) : stored(key);
}

function put(key, value) {
  const saved = store(key, value);
  if (saved) memory.delete(key);
  else memory.set(key, value);
  return saved;
}

export function readDraft(id) {
  return get(keyOf(id)) || "";
}

const skillsKey = id => "romacs-skills:" + id;

export function draftSkills(id, text) {
  const saved = get(skillsKey(id));
  return retainedSkills(saved ? saved.split(" ") : [], text);
}

export function retainedSkills(names, text) {
  if (!names.length) return [];
  const words = new Set();
  for (const word of text.split(/[ \t\r\n]+/)) {
    if (!word.startsWith("$")) continue;
    words.add(word);
    words.add(word.replace(/[\]),.!?;:]+$/, ""));
  }
  return names.filter(name => words.has(name));
}

// Returns false when only memory holds it.
export function writeDraft(id, text, skills = []) {
  if (id != null) put(skillsKey(id), skills.join(" ") || null);
  return put(keyOf(id), text ? String(text) : null);
}

// After SENTTEXT went: drop the draft unless it has been edited since.
export function clearDraft(id, sentText) {
  const key = keyOf(id);
  if ((get(key) || "") === (sentText || "")) writeDraft(id, "");
}

export function readChoice() {
  try {
    const choice = JSON.parse(get(CHOICE));
    return choice && typeof choice === "object" ? choice : null;
  } catch {
    return null;
  }
}

export function writeChoice(choice) {
  return put(CHOICE, choice ? JSON.stringify(choice) : null);
}
