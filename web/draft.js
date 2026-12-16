// A new session as t3code's draft thread: "What should we work on in
// PROJECT?" over a composer whose chip chooses the model.  The first message
// starts the session (agents/start).

import {cached, save} from "./cache.js";
import {fillProviders, fillModels, fillEfforts, linkPickers, modelLabel} from "./models.js";
import {projectOf} from "./list.js";

const home = path => path.replace(/^\/home\/[^/]+/, "~");
const nameOf = cwd => cwd.split("/").filter(Boolean).pop() || cwd;

// The projects a query names, pinned first, then the newest.
export function matchProjects(projects, query, isPinned = () => false) {
  const folded = query.trim().toLowerCase();
  return projects
    .filter(project => !folded || home(project.cwd).toLowerCase().includes(folded))
    .sort((a, b) => isPinned(b) - isPinned(a) || (b.last_time || 0) - (a.last_time || 0));
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

export function makeDraft({client, isPinned, notice, started}) {
  const $ = id => document.getElementById(id);
  let projects = [];
  let loading = false, sending = false;
  cached("projects").then(saved => {
    if (projects.length || !Array.isArray(saved) || !saved.every(p => typeof p?.cwd === "string")) return;
    projects = saved;
    if (document.body.dataset.view === "draft") displayProjects();
  });
  let choice = {cwd: "", provider: "", model: "", effort: ""};
  const pinned = project => isPinned("project", projectOf(project));

  function drawProject() {
    const button = $("draft-project");
    button.textContent = choice.cwd ? nameOf(choice.cwd) : "a project";
    button.title = choice.cwd ? home(choice.cwd) : "";
    drawSend();
  }

  function drawModel() {
    const parts = [el("span", "provider", choice.provider || "default"),
      el("span", "name", modelLabel(choice.provider, choice.model))];
    if (choice.effort) parts.push(el("span", "effort", choice.effort));
    parts.push(el("span", "caret", "▾"));
    $("draft-model").replaceChildren(...parts);
  }

  function drawSend() {
    $("draft-send").disabled = sending || !choice.cwd || !$("draft-message").value.trim();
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
    if (!$("projects").hidden) drawProjects();
    if (!choice.cwd && projects.length) choice.cwd = matchProjects(projects, "", pinned)[0].cwd;
    drawProject();
  }

  function drawProjects() {
    const found = matchProjects(projects, $("project-query").value, pinned);
    $("project-list").replaceChildren(...found.map(project => {
      const item = el("button", "project-item");
      item.type = "button";
      item.classList.toggle("chosen", project.cwd === choice.cwd);
      item.append(el("span", "project-name", nameOf(project.cwd)), el("span", "project-path", home(project.cwd)));
      item.onclick = () => { choice.cwd = project.cwd; $("projects").hidden = true; drawProject(); $("draft-message").focus(); };
      return item;
    }));
    if (!found.length) $("project-list").replaceChildren(el("p", "sheet-note", "No matching projects."));
  }

  function chooseProject() {
    $("project-query").value = "";
    drawProjects();
    $("projects").hidden = false;
    $("project-query").focus();
  }

  function chooseModel() {
    fillProviders($("draft-provider"), choice.provider);
    fillModels($("draft-model-id"), choice.provider, choice.model);
    fillEfforts($("draft-effort"), choice.provider, choice.model, choice.effort);
    $("draft-models").hidden = false;
  }

  function takeModel(event) {
    event.preventDefault();
    choice = {...choice, provider: $("draft-provider").value, model: $("draft-model-id").value, effort: $("draft-effort").value};
    $("draft-models").hidden = true;
    drawModel();
  }

  async function start(event) {
    event.preventDefault();
    const prompt = $("draft-message").value.trim();
    if (sending || !choice.cwd || !prompt) return;
    sending = true;
    $("draft-send").disabled = true;
    try {
      const params = {cwd: choice.cwd, prompt};
      for (const key of ["provider", "model", "effort"]) if (choice[key]) params[key] = choice[key];
      const result = await client.command("agents/start", params);
      $("draft-message").value = "";
      if (result.id) started(result.id);
    } catch (err) {
      notice(`Not started: ${err.message}`);
    } finally {
      sending = false;
      drawSend();
    }
  }

  const closeOnBackdrop = sheet => sheet.addEventListener("click", event => { if (event.target === sheet) sheet.hidden = true; });
  $("draft-project").onclick = chooseProject;
  $("project-query").oninput = drawProjects;
  $("draft-model").onclick = chooseModel;
  $("draft-models-form").onsubmit = takeModel;
  $("draft-models-cancel").onclick = () => { $("draft-models").hidden = true; };
  $("draft-composer").onsubmit = start;
  $("draft-message").oninput = drawSend;
  $("draft-message").onkeydown = event => {
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) start(event);
  };
  closeOnBackdrop($("projects"));
  closeOnBackdrop($("draft-models"));
  linkPickers({provider: $("draft-provider"), model: $("draft-model-id"), effort: $("draft-effort")});

  // Show the draft; FROM ({cwd, provider, model, effort}) seeds its choices.
  return function show(from) {
    if (from) choice = {cwd: from.cwd || "", provider: from.provider || "", model: from.model || "", effort: from.effort || ""};
    displayProjects();
    drawModel();
    loadProjects();
    $("draft-message").focus();
  };
}
