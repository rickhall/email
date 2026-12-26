import { localSetting } from './settings';
import { platform } from './platform';
import { SWIPE_ACTIONS, type SwipeAction } from './swipe';

// What swiping a row of the message list does (Settings › Keyboard and trackpad › Trackpad):
// whether it does anything, what each way does. On this
// computer, like the other choices of the window.

const valid = (fallback: SwipeAction) => (raw: unknown): SwipeAction => ((SWIPE_ACTIONS as unknown[]).includes(raw) ? (raw as SwipeAction) : fallback);

/** On by default only on a Mac, where the system says when the fingers lift and a swipe acts
 *  then. Elsewhere a swipe acts the moment its bar is full, which is easy to do by accident;
 *  Settings turns it on. */
export const [swipeOn, setSwipeOn] = localSetting<boolean>('ui.swipeOn', (raw) => (typeof raw === 'boolean' ? raw : platform === 'macos'));
export const [swipeLeft, setSwipeLeft] = localSetting<SwipeAction>('ui.swipeLeft', valid('trash'));
export const [swipeRight, setSwipeRight] = localSetting<SwipeAction>('ui.swipeRight', valid('read'));

/** The wheel's sideways sign follows the system's scrolling direction, not the fingers': a Mac's
 *  "natural" scrolling moves the content with them, and so does a touchpad on Linux often
 *  enough, but Windows starts the other way. When the row moves against the fingers this turns
 *  the swipe round. Kept on this computer only (it's about its touchpad). */
export const [swipeFlip, setSwipeFlip] = localSetting<boolean>('ui.swipeFlip', (raw) => (typeof raw === 'boolean' ? raw : platform === 'windows'));
