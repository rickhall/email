// Swiping a row of the message list sideways. A browser gives no "swipe" event: two fingers on a
// trackpad (any system) and one finger on a Magic Mouse both arrive as `wheel` events with a
// horizontal delta, followed on a Mac by a tail of momentum after the fingers lift. This turns
// that stream into one gesture. (Plain logic, no imports: unit tested. The list does the rest:
// see `MessageList`.)
//
// The wheel says nothing of whether the fingers are still down, and a hand held still sends
// nothing at all. So nothing here guesses at "let go" (from a pause, the size of the steps or
// the speed). Where the system says so (macOS: its scroll events have a phase, and the app
// passes on the one that ends the touch: `scroll-lift`), the swipe acts as Mail does: the row
// follows the fingers, and what happens is decided when they lift, by how far it went and how
// fast, and the bar says what lifting now would do. Elsewhere there is only what can be seen:
// the row follows, the bar fills, and the swipe acts the moment it is full. Either way going
// back does nothing, and a swipe left alone for a while is over: the row slides back.

/** What a swipe can do to the row. */
export type SwipeAction = 'none' | 'trash' | 'archive' | 'read' | 'star';
export const SWIPE_ACTIONS: SwipeAction[] = ['trash', 'read', 'archive', 'star', 'none'];

/** How far across the row (a share of its width) the bar is full and the swipe acts. */
export const SWIPE_AT = 0.5;
/** A gesture that isn't a swipe in progress (one that has acted, or up and down) is over after
 *  this long without an event (the momentum's events are closer together than that). */
export const SWIPE_QUIET_MS = 140;
/** A swipe in progress is waited for this long: fingers held still on a trackpad or a mouse send
 *  nothing, and moving on again is the same swipe. */
export const SWIPE_HOLD_MS = 700;
/** With the system's word for the fingers lifting there is no guessing, and a swipe can be held
 *  still as long as anyone likes: it is only given up on after this long (a lift never came). */
export const SWIPE_LIFT_HOLD_MS = 4000;
/** Lifting counts the speed it was going for this long on (milliseconds): a flick of 2 px/ms is
 *  taken as that much further than where it was lifted. And not from hardly anywhere: the
 *  larger of this share of the width and these pixels. */
export const PROJECT_MS = 120;
export const FLICK_MIN = 0.15;
export const FLICK_MIN_PX = 40;
/** The speed is taken over the last this-many milliseconds of the swipe. */
const SPEED_WINDOW_MS = 100;
/** Scrolled this far (either way) before the gesture is called sideways or up-and-down. */
const DECIDE_AT = 6;

export interface Swipe {
  /** scrolled sideways so far (the wheel's own sign: positive is what a swipe left gives where
   *  scrolling is "natural", as on a Mac) and up and down */
  x: number;
  y: number;
  /** what the gesture turned out to be, once clear: a swipe only if sideways */
  axis: 'x' | 'y' | null;
  /** it has acted (or been put back): nothing more until the next gesture */
  done: boolean;
  /** this event began a gesture (a pause before it, or a new swipe over the old one's momentum) */
  began: boolean;
  /** it began over the momentum of the one before, without a pause: a new swipe, or (just after
   *  the fingers lifted) that momentum itself, for which no lift will come */
  over: boolean;
  /** time of its last event, and the last step's size */
  at: number;
  last: number;
  /** where it was [time, x] over the last 100 ms, to tell its speed */
  hist: [number, number][];
}

export const newSwipe = (): Swipe => ({ x: 0, y: 0, axis: null, done: false, began: false, over: false, at: -Infinity, last: 0, hist: [] });

/** Wheel deltas in pixels (a line is about 16, a page the height of the list). */
export function wheelPixels(e: { deltaX: number; deltaY: number; deltaMode: number }, page = 600): [number, number] {
  const k = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? page : 1;
  return [e.deltaX * k, e.deltaY * k];
}

/** A step this small is never a new swipe over the momentum of one that has acted: the tail's
 *  steps are whole pixels that jump about (1, 1, 3), and taking one for a swipe began one on
 *  the row that had moved up under the pointer. */
export const AGAIN_MIN = 6;

/** How long without an event ends this gesture. One that may be only momentum (`over`) isn't
 *  held for a lift that may never come. */
export const swipeWait = (s: Swipe, hold = SWIPE_HOLD_MS): number =>
  s.axis === 'x' && !s.done ? (s.over ? Math.min(hold, SWIPE_HOLD_MS) : hold) : SWIPE_QUIET_MS;

/** The gesture after one more wheel event at time `at`: a new one if the last is over, or if
 *  this is a swipe begun over the momentum of one that has acted (a step much larger than the
 *  last, or the other way), so a swipe can follow another at once. */
export function swipeStep(s: Swipe, dx: number, dy: number, at: number, hold = SWIPE_HOLD_MS): Swipe {
  const abs = Math.abs(dx);
  const pause = at - s.at > swipeWait(s, hold);
  const again = !pause && s.done && abs >= AGAIN_MIN && (abs > s.last * 2 || (s.x !== 0 && dx * s.x < 0));
  const fresh = pause || again;
  const n = fresh ? newSwipe() : { ...s };
  n.began = fresh;
  if (fresh) n.over = again;
  n.at = at;
  if (n.done) {
    if (abs > 0) n.last = abs;
    return n;
  }
  n.x += dx;
  n.y += dy;
  n.hist = [...n.hist.filter((h) => at - h[0] <= SPEED_WINDOW_MS), [at, n.x]];
  if (!n.axis && Math.abs(n.x) + Math.abs(n.y) >= DECIDE_AT) n.axis = Math.abs(n.x) > Math.abs(n.y) * 1.5 ? 'x' : 'y';
  if (abs > 0) n.last = abs;
  return n;
}

/** Which way the row has gone, once the gesture is sideways. Left is a swipe left: scrolled
 *  right, the content moving with the fingers. */
export const swipeSide = (s: Swipe): 'left' | 'right' | null => (s.axis !== 'x' || s.x === 0 ? null : s.x > 0 ? 'left' : 'right');

/** How far the row is drawn from its place (negative: to the left), for a row `width` wide:
 *  with the fingers, as far as the bar is full. */
export const swipeOffset = (s: Swipe, width: number, at = SWIPE_AT, lift = false): number => {
  const max = width * (lift ? 0.85 : at);
  return s.axis === 'x' ? -Math.max(-max, Math.min(max, s.x)) : 0;
};

/** Taken as far as the bar is full: the swipe acts. */
export const swipePast = (s: Swipe, width: number, at = SWIPE_AT): boolean => s.axis === 'x' && Math.abs(s.x) >= width * at;

/** How far toward that (0 to 1), for the bar to fill in as it goes. */
export const swipeProgress = (s: Swipe, width: number, at = SWIPE_AT): number => (s.axis === 'x' ? Math.min(1, Math.abs(s.x) / (width * at)) : 0);

/** How fast it is going sideways, pixels a millisecond (the wheel's sign), over the last 100 ms:
 *  from where it was then to where it is, so a burst of events together doesn't count as fast. */
export function swipeSpeed(s: Swipe): number {
  const a = s.hist[0];
  const b = s.hist[s.hist.length - 1];
  return a && b && b[0] - a[0] >= 30 ? (b[1] - a[1]) / (b[0] - a[0]) : 0;
}

/** Fingers lifting now: does it act? Yes if it has gone as far as the bar is full; or, if it has
 *  gone a little way, when its speed in that direction would carry it that far. Going slow, or
 *  slowing down, it doesn't. (The bar shows this, as it goes.) */
export const swipeActsOnLift = (s: Swipe, width: number, at = SWIPE_AT): boolean => {
  if (s.axis !== 'x') return false;
  const far = Math.abs(s.x);
  if (far >= width * at) return true;
  if (far < Math.max(FLICK_MIN_PX, width * FLICK_MIN)) return false;
  return far + Math.max(0, swipeSpeed(s) * Math.sign(s.x)) * PROJECT_MS >= width * at;
};
