// A list row's gestures, as a phone's lists have them: swipe it left past
// a threshold, or hold it, to act on it; a tap still opens it.  Vertical
// scrolling stays the browser's (touch-action: pan-y): a gesture is the
// row's only once it moves more across than down.

const SLOP = 10, HOLD = 500;
let busy = false, later = null, release = 0;

// Run FN now, or once the gesture under way ends: a row redrawn under a
// finger would drop it.
export function whenStill(fn) {
  if (busy) later = fn; else fn();
}

function still() {
  busy = false;
  const fn = later;
  later = null;
  if (fn) fn();
}

// Wrap ROW so it slides over LABEL.  Swiped past the threshold it calls
// ACT, which may return a promise; held, HOLD.  Returns the wrapper.
export function swipeable(row, {label, act, hold}) {
  const wrap = document.createElement("div");
  wrap.className = "swipe";
  const under = document.createElement("span");
  under.className = "swipe-action";
  under.textContent = label;
  wrap.append(under, row);

  let start = null, timer = 0, swiping = false, used = false;
  const threshold = () => Math.min(120, row.offsetWidth * 0.4);
  const slide = x => { row.style.transform = x ? `translateX(${x}px)` : ""; };
  const reset = () => {
    clearTimeout(timer);
    start = null;
    swiping = false;
    row.classList.remove("pressing");
    wrap.classList.remove("swiping", "armed");
  };
  // A tap's row stays until its click, which opens it, has come.
  const end = tap => { reset(); slide(0); if (tap) release = setTimeout(still, 400); else still(); };

  row.addEventListener("pointerdown", event => {
    if (start || event.button !== 0) return;
    used = false;
    if (event.target.closest(".count, .settle-btn")) return;
    start = {x: event.clientX, y: event.clientY, id: event.pointerId};
    busy = true;
    clearTimeout(release);
    row.classList.add("pressing");
    timer = setTimeout(() => {
      used = true;
      navigator.vibrate?.(15);
      end();
      hold();
    }, HOLD);
  });
  row.addEventListener("pointermove", event => {
    if (!start || event.pointerId !== start.id) return;
    const dx = event.clientX - start.x, dy = event.clientY - start.y;
    if (!swiping) {
      if (Math.abs(dx) < SLOP && Math.abs(dy) < SLOP) return;
      if (dx >= 0 || Math.abs(dx) <= Math.abs(dy)) return end();
      clearTimeout(timer);
      swiping = used = true;
      row.classList.remove("pressing");
      row.setPointerCapture(event.pointerId);
      wrap.classList.add("swiping");
    }
    const x = Math.min(0, dx);
    slide(x);
    wrap.classList.toggle("armed", -x > threshold());
  });
  row.addEventListener("pointerup", event => {
    if (!start || event.pointerId !== start.id) return;
    if (!swiping) return end(true);
    if (!wrap.classList.contains("armed")) return end();
    reset();
    wrap.classList.add("gone");
    slide(-row.offsetWidth);
    Promise.resolve(act()).finally(still);
  });
  row.addEventListener("pointercancel", () => { if (start) end(); });
  // Touch release can synthesize a click on the newly opened sheet,
  // outside the row that handles pointer clicks below.
  row.addEventListener("touchend", event => {
    if (used && event.cancelable) event.preventDefault();
  }, {passive: false});
  // A hold or a swipe is not also a tap.
  wrap.addEventListener("click", event => {
    if (release) { clearTimeout(release); release = 0; setTimeout(still); }
    if (used) { event.stopPropagation(); event.preventDefault(); used = false; }
  }, true);
  row.addEventListener("contextmenu", event => event.preventDefault());
  return wrap;
}
