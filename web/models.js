// Providers and their models, as `agents/providers.list` names them, and the
// selects that choose among them.  A provider is an instance of a harness
// ("claude2" runs the claude harness); a session keeps its provider for
// life, and changes model and effort from its next turn.

let catalog = [];

export async function loadProviders(client) {
  const reply = await client.paged("agents/providers.list", {}, "providers");
  catalog = reply.providers || [];
  return catalog;
}

export const providerNames = () => catalog.map(provider => provider.name);

function find(provider, model) {
  const entry = catalog.find(each => each.name === provider);
  return {entry, model: entry && entry.models.find(each => each.id === model)};
}

// How a model reads: its label ("Opus 5.5"), else its id, else that it is the default.
export function modelLabel(provider, model) {
  const found = find(provider, model).model;
  return found ? found.label : model || "Default model";
}

function option(value, text, selected) {
  const node = document.createElement("option");
  node.value = value;
  node.textContent = text;
  node.selected = selected;
  return node;
}

export function fillProviders(select, chosen) {
  const names = providerNames();
  if (chosen && !names.includes(chosen)) names.unshift(chosen);
  select.replaceChildren(option("", "Default", !chosen), ...names.map(name => option(name, name, name === chosen)));
}

export function fillModels(select, provider, chosen) {
  const {entry} = find(provider);
  const models = entry ? entry.models : [];
  const options = models.map(model => option(model.id, model.label, model.id === chosen));
  if (chosen && !models.some(model => model.id === chosen)) options.unshift(option(chosen, chosen, true));
  select.replaceChildren(option("", "Default", !chosen), ...options);
}

export function fillEfforts(select, provider, model, chosen) {
  const efforts = (find(provider, model).model || {}).efforts || [];
  select.replaceChildren(option("", "Default", !efforts.includes(chosen)),
    ...efforts.map(effort => option(effort, effort, effort === chosen)));
  select.disabled = !efforts.length;
}

// Wire a provider/model/effort trio so each choice refills what follows it.
export function linkPickers({provider, model, effort}) {
  const providerOf = () => provider ? provider.value : model.dataset.provider;
  if (provider) provider.onchange = () => { fillModels(model, providerOf(), ""); model.onchange(); };
  model.onchange = () => fillEfforts(effort, providerOf(), model.value, effort.value);
}
