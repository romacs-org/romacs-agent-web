// Only the visible Claude session needs a journal snapshot. One outstanding
// request at a time, with its lifetime tied to that session and visibility.
export function watchWorkflows(show) {
  let current = null, controller, timer;

  async function poll() {
    clearTimeout(timer);
    controller?.abort();
    controller = null;
    if (!current || document.hidden) return;
    const request = new AbortController();
    controller = request;
    const {signal} = request;
    const timeout = setTimeout(() => request.abort("timeout"), 15000);
    signal.addEventListener("abort", () => clearTimeout(timeout), {once: true});
    try {
      const response = await fetch("/workflows?id=" + encodeURIComponent(current), {signal, cache: "no-store"});
      if (!response.ok) throw new Error(String(response.status));
      const runs = await response.json();
      if (!signal.aborted) show(runs);
    } catch {
      if (controller === request) show(null);
    } finally {
      clearTimeout(timeout);
      if (controller === request) timer = setTimeout(poll, 5000);
    }
  }

  document.addEventListener("visibilitychange", poll);
  return id => {
    if (current === id) return;
    current = id;
    show([]);
    poll();
  };
}
