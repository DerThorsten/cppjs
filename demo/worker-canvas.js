// Helpers of the demo page for a runtime in a web worker that draws on the
// page's canvas (an OffscreenCanvas). The same file in rjs and cppjs.

// Input events do not reach a worker. The page sends plain copies of them,
// the worker dispatches them on its OffscreenCanvas (an EventTarget): code
// there listens with canvas.addEventListener as it would on the page.
const TYPES = ["pointerdown", "pointermove", "pointerup", "pointercancel", "mousedown", "mousemove", "mouseup", "click",
  "dblclick", "wheel", "keydown", "keyup"];
const FIELDS = ["offsetX", "offsetY", "clientX", "clientY", "movementX", "movementY", "button", "buttons", "pointerId",
  "pointerType", "pressure", "key", "code", "repeat", "ctrlKey", "shiftKey", "altKey", "metaKey", "deltaX", "deltaY", "deltaMode"];

// page: `post(fields)` gets every input event of the canvas, and "resize"
// (width, height: its size on the page)
export function sendCanvasEvents(canvas, post) {
  canvas.tabIndex = 0; // so that it gets key events
  for (const type of TYPES) {
    canvas.addEventListener(type, (event) => {
      const fields = { type };
      for (const name of FIELDS) if (name in event) fields[name] = event[name];
      post(fields);
    });
  }
  new ResizeObserver(() => post({ type: "resize", width: canvas.clientWidth, height: canvas.clientHeight })).observe(canvas);
}

// worker: what sendCanvasEvents posted becomes an event of the OffscreenCanvas
export function dispatchCanvasEvent(canvas, { type, ...fields }) {
  canvas.dispatchEvent(Object.assign(new Event(type), fields, { preventDefault() {} }));
}

// What code started with a function of the runtime (`mine(value)` says so):
// animation frames, timers, listeners. The function returned stops them all.
export function trackStarted(scope, mine) {
  let started = [];
  const track = (owner, name, undo) => {
    const original = owner[name];
    owner[name] = function (...args) {
      const result = original.apply(this, args);
      if (args.some(mine)) started.push(() => undo(this, result, args));
      return result;
    };
  };
  track(scope, "requestAnimationFrame", (_, id) => scope.cancelAnimationFrame(id));
  track(scope, "setTimeout", (_, id) => scope.clearTimeout(id));
  track(scope, "setInterval", (_, id) => scope.clearInterval(id));
  track(EventTarget.prototype, "addEventListener", (target, _, args) => target.removeEventListener(...args));
  return () => {
    started.forEach((undo) => undo());
    started = [];
  };
}
