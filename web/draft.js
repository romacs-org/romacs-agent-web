import {$, el} from "./dom.js";
import {composerTray, messageParts} from "./attachments.js";
// A new session starts with the first message. Keep the draft until agents/start succeeds.

import {cached, save} from "./cache.js";
import {fillProviders, fillModels, fillEfforts, linkPickers, modelLabel} from "./models.js";
import {projectOf} from "./list.js";
import {readDraft, writeDraft, clearDraft, readChoice, writeChoice} from "./drafts.js";

const home = path => path.replace(/^\/home\/[^/]+/, "~");
const nameOf = cwd => cwd.split("/").filter(Boolean).pop() || cwd;

// The projects a query names, pinned first, then the newest.
export function matchProjects(projects, query, isPinned = () => false) {
  const folded = query.trim().toLowerCase();
  return projects
    .filter(project => !folded || home(project.cwd).toLowerCase().includes(folded))
    .sort((a, b) => isPinned(b) - isPinned(a) || (b.last_time || 0) - (a.last_time || 0));
}

export function makeDraft({client, rows, isPinned, notice, composerCompletion, started}) {
  let projects = [];
  let loading = false, sending = false;
  let revision = 0;
  cached("projects").then(saved => {
    if (projects.length || !Array.isArray(saved) || !saved.every(p => typeof p?.cwd === "string")) return;
    projects = saved;
    if (document.body.dataset.view === "draft") displayProjects();
  });
  const field = (from, key) => typeof from?.[key] === "string" ? from[key] : "";
  const choiceOf = from => ({cwd: field(from, "cwd"), provider: field(from, "provider"), model: field(from, "model"), effort: field(from, "effort")});
  let choice = choiceOf(readChoice());
  const choose = next => { invalidate(); choice = choiceOf(next); writeChoice(choice); };
  const pinned = project => isPinned("project", projectOf(project));

  // Its directory's name, with the one above it where another shares it.
  function labelOf(cwd) {
    const name = nameOf(cwd), known = [...projects, ...rows.values()];
    const shared = known.some(other => other.cwd && other.cwd !== cwd && nameOf(other.cwd) === name);
    return shared ? cwd.split("/").filter(Boolean).slice(-2).join("/") : name;
  }

  function drawProject() {
    const button = $("draft-project");
    button.textContent = choice.cwd ? labelOf(choice.cwd) : "a project";
    button.title = choice.cwd ? home(choice.cwd) : "";
    drawSend();
  }

  function drawModel() {
    const parts = [];
    if (choice.provider) parts.push(el("span", "provider", choice.provider));
    parts.push(el("span", "name", modelLabel(choice.provider, choice.model)));
    if (choice.effort) parts.push(el("span", "effort", choice.effort));
    parts.push(el("span", "caret", "▾"));
    $("draft-model").replaceChildren(...parts);
  }

  const tray = composerTray("draft-", () => { invalidate(); drawSend(); }, notice);
  const invalidate = composerCompletion("draft-", tray, () => {
    if (document.body.dataset.view !== "draft" || !choice.cwd) return null;
    const {cwd, provider} = choice;
    return provider ? {cwd, provider} : {cwd};
  }, $("draft-effort"));

  function drawSend() {
    $("draft-send").disabled = sending || !choice.cwd || tray.uploading() ||
      (!$("draft-message").value.trim() && !tray.paths().length);
  }

  async function loadProjects() {
    if (loading) return;
    loading = true;
    try {
      const reply = await client.paged("agents/projects.list", {}, "projects");
      projects = reply.projects || [];
      save("projects", projects);
    } catch (err) {
      notice(`Could not list projects: ${err.message}`);
    }
    loading = false;
    displayProjects();
  }

  function displayProjects() {
    if ($("projects").open) drawProjects();
    if (!choice.cwd && projects.length) choose({...choice, cwd: matchProjects(projects, "", pinned)[0].cwd});
    drawProject();
  }

  function drawProjects() {
    const found = matchProjects(projects, $("project-query").value, pinned);
    $("project-list").replaceChildren(...found.map(project => {
      const item = el("button", "project-item");
      item.type = "button";
      item.classList.toggle("chosen", project.cwd === choice.cwd);
      item.append(el("span", "project-name", nameOf(project.cwd)), el("span", "project-path", home(project.cwd)));
      item.onclick = () => { choose({...choice, cwd: project.cwd}); $("projects").close(); drawProject(); $("draft-message").focus(); };
      return item;
    }));
    if (!found.length) $("project-list").replaceChildren(el("p", "sheet-note", "No matching projects."));
  }

  function chooseProject() {
    $("project-query").value = "";
    drawProjects();
    $("projects").showModal();
    $("project-query").focus();
  }

  function chooseModel() {
    fillProviders($("draft-provider"), choice.provider);
    fillModels($("draft-model-id"), choice.provider, choice.model);
    fillEfforts($("draft-effort"), choice.provider, choice.model, choice.effort);
    $("draft-models").showModal();
  }

  function takeModel(event) {
    event.preventDefault();
    choose({...choice, provider: $("draft-provider").value, model: $("draft-model-id").value, effort: $("draft-effort").value});
    $("draft-models").close();
    drawModel();
  }

  async function start(event) {
    event.preventDefault();
    const text = $("draft-message").value, paths = tray.paths();
    const prompt = messageParts(text.trim(), paths, false).text;
    if (sending || !choice.cwd || tray.uploading() || !prompt) return;
    invalidate();
    const origin = revision;
    sending = true;
    $("draft-send").disabled = true;
    try {
      const params = {cwd: choice.cwd, prompt};
      for (const key of ["provider", "model", "effort"]) if (choice[key]) params[key] = choice[key];
      const result = await client.command("agents/start", params);
      if (origin !== revision) return;
      tray.removeSent(paths);
      clearDraft(null, text);
      if ($("draft-message").value === text) $("draft-message").value = "";
      if (!result.id || document.body.dataset.view !== "draft") return;
      if ($("draft-message").value || tray.uploading() || tray.paths().length) {
        notice("Session started. Your new draft is still here.");
      } else {
        started(result.id);
      }
    } catch (err) {
      notice(`Not started: ${err.message}`);
    } finally {
      sending = false;
      drawSend();
    }
  }

  $("draft-project").onclick = chooseProject;
  $("project-query").oninput = drawProjects;
  $("draft-model").onclick = chooseModel;
  $("draft-models-form").onsubmit = takeModel;
  $("draft-models-cancel").onclick = () => { $("draft-models").close(); };
  $("draft-composer").onsubmit = start;
  $("draft-message").oninput = () => { writeDraft(null, $("draft-message").value); drawSend(); };
  $("draft-message").onkeydown = event => {
    if (!event.defaultPrevented && !event.isComposing && event.key === "Enter" && (event.ctrlKey || event.metaKey)) start(event);
  };
  linkPickers({provider: $("draft-provider"), model: $("draft-model-id"), effort: $("draft-effort")});

  // Show the draft; FROM ({cwd, provider, model, effort}) seeds its choices.
  function show(from) {
    revision++;
    if (from) choose(from);
    $("draft-message").value = readDraft(null);
    displayProjects();
    drawModel();
    loadProjects();
    $("draft-message").focus();
  };
  return {show, drawModel, invalidate, clearAttachments: tray.clear};
}
