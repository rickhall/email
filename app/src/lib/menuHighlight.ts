// One lit entry in a menu, whichever of the two moved last: the pointer or the keys. Lit is the
// entry under the pointer (`:hover`) and the one the keys are on (`:focus-visible`), which the
// browser shows only after a key was used, so a menu opened then had both. So the focus goes
// along with the pointer, and while the keys are in use (`data-menu-keys`) the pointer lights
// nothing (styles.css, `.vm-item`).

const root = document.documentElement;
const pointer = () => root.removeAttribute('data-menu-keys');

export function followPointerInMenus(): void {
  window.addEventListener('keydown', () => root.setAttribute('data-menu-keys', ''), true);
  window.addEventListener('mousedown', pointer, true);
  window.addEventListener(
    'mousemove',
    (e) => {
      pointer();
      const item = (e.target as Element | null)?.closest?.<HTMLElement>('.vm-item:not(.disabled)');
      const now = document.activeElement;
      // Only from another entry, or the menu itself: not out of a field in it (a snooze's time).
      if (item && now !== item && (now?.classList.contains('vm-item') || (now?.getAttribute('role') === 'menu' && now.contains(item)))) item.focus({ preventScroll: true });
    },
    true,
  );
}
