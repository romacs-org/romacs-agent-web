// Where a history can be cut, so that its end is drawn first and what is above
// it after, each piece by itself, and the whole is as if drawn in one go.

// The calls EVENT speaks of, by their ids or their tasks'.
export const callsOf = event => [isCall(event) ? null : event.id, event.parent, event.task].filter(Boolean);

// The calls that begin in UNITS, and their tasks.
export const callsIn = units => new Set(units.flatMap(unit => unit.events)
  .flatMap(event => isCall(event) ? [event.id] : event.type === "task" ? [event.task] : []));

const isCall = event => event.type === "tool" && event.state === "started";
const isPrompt = event => event.type === "input" || event.type === "incoming" || event.type === "arrival";

// These end the words before them, so nothing drawn above changes with them.
const canBegin = unit => {
  const first = unit.events[0];
  return Boolean(first) && !first.parent && (isCall(first) || isPrompt(first));
};

// About how much of a screen an event fills: words by their length.
const sizeOf = event => event.type === "delta" || event.type === "thinking" ? (event.text?.length || 0) / 200 : 1;

// For each of UNITS, the first one whose calls it speaks of, itself if none;
// and of the calls still running at the end, whose rest is to come.
function reaches(units) {
  const begun = new Map(), running = new Map();
  const reach = units.map(({events}, at) => {
    let first = at;
    for (const event of events) {
      if (isCall(event)) { begun.set(event.id, at); running.set(event.id, at); }
      else if (event.type === "tool") running.delete(event.id);
      else if (event.type === "done" && !event.parent) running.clear();   // interrupted, they never end
      for (const id of callsOf(event)) first = Math.min(first, begun.get(id) ?? at);
      if (event.type === "task" && event.task && begun.has(event.id)) begun.set(event.task, begun.get(event.id));
    }
    return first;
  });
  return {reach, running: Math.min(Infinity, ...running.values())};
}

// UNITS in pieces of at least LEAST events or so, the oldest first.
export function pieces(units, least = 20) {
  const {reach, running} = reaches(units);
  const cuts = [];
  let end = units.length, needed = running, size = 0;
  for (let at = units.length - 1; at > 0; at--) {
    needed = Math.min(needed, reach[at]);
    for (const event of units[at].events) size += sizeOf(event);
    if (size < least || needed < at || !canBegin(units[at])) continue;
    cuts.unshift(units.slice(at, end));
    end = at;
    size = 0;
  }
  return [units.slice(0, end), ...cuts];
}
