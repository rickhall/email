import { mobile } from './platform';

// A phone or tablet (Android's or Apple's) runs the app in the one window it has, and decides
// itself what starts with it and what opens links. What asks for another window there, or for
// something only a computer has, is left out: ask `phone()`, not the platform.

/** The app is on a phone or tablet. (A function: a phone's layout may come to go by the width too.) */
export const phone = (): boolean => mobile;
