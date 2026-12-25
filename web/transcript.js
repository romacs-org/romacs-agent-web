import {Chat} from "./chat.js";
import {el} from "./dom.js";
import {callsIn, callsOf, pieces} from "./pieces.js";

const STILL = 150;   // ms without a scroll before older words are put above

// The followed session's transcript and the place in it.  A history's end shows
// at once; the older pieces come above it, one at a time, moving nothing on
// screen.  FILLED runs after each.
export function makeTranscript({scroller, events, latest, visit, filled}) {
  const chat = new Chat(events, {painted: followLatest, visit});
  let shown = false;     // a history is drawn, if only its end
  let last = null;       // the last unit drawn
  let older = [];        // the pieces still to draw, the oldest first
  let timer = 0, frame = 0;

  const whole = () => !older.length;

  /* The place */
  // Whether the reader is at the end, so new words keep it in view. Scrolling
  // up at all leaves it, and a reply outgrowing the last scroll does not.
  let pinned = true, lastTop = 0, movedAt = -Infinity, touched = false;
  const below = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
  function setPinned(on) {
    pinned = on;
    lastTop = scroller.scrollTop;
    latest.hidden = on;
    if (on) delete latest.dataset.news;
  }
  function toEnd() { scroller.scrollTop = scroller.scrollHeight; setPinned(true); }
  function followLatest() { if (shown && pinned) toEnd(); }
  function restore(top) {
    scroller.scrollTop = top ?? scroller.scrollHeight;
    setPinned(top == null || below() <= 2);
  }

  scroller.addEventListener("scroll", () => {
    if (scroller.scrollTop === lastTop) return;   // this module's own, not the reader's
    movedAt = performance.now();
    setPinned(scroller.scrollTop < lastTop ? below() <= 2 : pinned || below() < 120);
  }, {passive: true});
  for (const type of ["touchstart", "touchend", "touchcancel"]) {
    scroller.addEventListener(type, event => { touched = event.touches.length > 0; }, {passive: true});
  }
  // Opening a row at the end grows it past the screen: that is reading, too.
  events.addEventListener("click", () => setPinned(below() <= 2));
  latest.onclick = toEnd;
  addEventListener("resize", followLatest);
  scroller.addEventListener("load", followLatest, true);
  scroller.addEventListener("loadedmetadata", followLatest, true);
  // A taller composer can cover the latest reply without resizing the window.
  // Only follow the bottom if the reader was there before the resize.
  let previousHeight = scroller.clientHeight;
  new ResizeObserver(() => {
    const height = scroller.clientHeight;
    if (shown && height < previousHeight &&
        scroller.scrollHeight - previousHeight - scroller.scrollTop <= 2) toEnd();
    previousHeight = height;
  }).observe(scroller);

  /* The older pieces */
  let owed = 0;   // the part of a pixel a scroll could not go, or pieces would add theirs up
  function drawPiece() {
    const end = () => events.getBoundingClientRect().bottom, was = end() - owed;
    chat.drawAbove(older.pop().flatMap(unit => unit.events));
    if (pinned) toEnd();
    else {
      scroller.scrollTop += end() - was;
      lastTop = scroller.scrollTop;
      owed = end() - was;
    }
    filled();
  }
  function fillSoon() {
    const still = () => !touched && performance.now() - movedAt > STILL;
    timer = setTimeout(() => {
      if (still()) drawPiece();
      if (!whole()) fillSoon();
    }, still() ? 0 : STILL);
  }
  function stopFilling() {
    cancelAnimationFrame(frame);
    clearTimeout(timer);
  }
  function finish() {
    stopFilling();
    while (!whole()) drawPiece();
  }

  // Where the reader is in the whole of it.  Null at the end, even while a
  // hidden page has yet to scroll to it.
  function place() {
    if (pinned) return null;
    finish();
    return scroller.scrollTop;
  }

  /* Drawing */
  function clear() {
    stopFilling();
    shown = touched = false;   // a finger on a line that goes is not heard to lift
    last = null;
    older = [];
    owed = 0;
    chat.reset();
  }

  function draw(units) {
    for (const unit of units) for (const event of unit.events) chat.draw(event);
    last = units.at(-1) ?? last;
  }

  // Draw those of UNITS after the last one drawn, and first the calls they speak of.
  function append(units) {
    const news = units.slice(last ? units.lastIndexOf(last) + 1 : 0);
    if (!whole()) {
      const undrawn = callsIn(older.flat());
      if (news.some(unit => unit.events.some(event => callsOf(event).some(id => undrawn.has(id))))) finish();
    }
    draw(news);
  }

  // Draw UNITS anew: their end now and the rest soon, or with a place TOP to go to all of them.
  function redraw(units, top, none) {
    clear();
    shown = true;
    if (none) chat.note({}, none);
    older = top == null ? pieces(units) : [units];
    draw(older.pop());
    if (chat.stream) chat.flushNow(chat.stream);
    restore(top);
    if (!whole()) frame = requestAnimationFrame(fillSoon);
  }

  // The fonts only a transcript has, an emoji's above all, take as long to load
  // as one takes to draw: have them loaded while nothing is.
  setTimeout(() => {
    const sample = el("p", "visually-hidden");
    sample.ariaHidden = "true";
    sample.append(el("i", null, "a"), "💭");
    document.body.append(sample);
    setTimeout(() => sample.remove(), 1000);
  }, 1000);

  return {
    toEnd, clear, place,
    stay: followLatest,   // what is below it changed its height
    // Bring what is shown up to UNITS: those it lacks if they go on from it,
    // else anew at TOP, or at the end.  NONE says why there are none.
    show(units, {top = () => null, none = null} = {}) {
      if (!last || !units.includes(last)) return redraw(units, top(), none);
      append(units);
      if (chat.stream) chat.flushNow(chat.stream);
      followLatest();
    },
    // UNITS begin further back than what is shown, which stays in place.
    showEarlier(units) {
      const fromEnd = scroller.scrollHeight - scroller.scrollTop;
      redraw(units, 0);
      restore(scroller.scrollHeight - fromEnd);
    },
    // UNITS came while they are read: the next frame paints them.
    follow(units) {
      append(units);
      chat.paintSoon();
      if (!pinned) latest.dataset.news = "true";
    },
    jump: id => chat.jump(id),
    get messages() { return chat.messages; },
    get whole() { return whole(); },
  };
}
