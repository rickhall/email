import { ChevronIcon, CloseIcon } from './Icons';
import { closeFind, findPos, findStep, findText, setFindText } from '../lib/findInMessage';

/** A find field: the text, "N of M", previous / next and close. Enter / Shift+Enter step,
 *  Ctrl/⌘+F picks the text again; Esc is the owner's (`onClose`). */
export function FindField(props: {
  class?: string;
  label: string;
  text: string;
  onText: (text: string) => void;
  pos: { index: number; total: number };
  onStep: (dir: 1 | -1) => void;
  onClose: () => void;
}) {
  return (
    <div class={`find-bar ${props.class ?? ''}`} role="search" aria-label={props.label}>
      <input
        type="text"
        placeholder={props.label}
        aria-label={props.label}
        spellcheck={false}
        autocomplete="off"
        value={props.text}
        onInput={(e) => props.onText(e.currentTarget.value)}
        onKeyDown={(e) => {
          // The bar's own keys: not the list's or the app's.
          e.stopPropagation();
          if (e.key === 'Enter') {
            e.preventDefault();
            props.onStep(e.shiftKey ? -1 : 1);
          } else if (e.key === 'Escape') {
            e.preventDefault();
            props.onClose();
          } else if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'f') {
            e.preventDefault();
            e.currentTarget.select();
          }
        }}
      />
      <span class="find-count" aria-live="polite">
        {props.text ? (props.pos.total ? `${props.pos.index + 1} of ${props.pos.total}` : 'None') : ''}
      </span>
      <button class="icon-btn find-prev" title="Previous (Shift+Enter)" aria-label="Previous match" disabled={!props.pos.total} onClick={() => props.onStep(-1)}>
        <ChevronIcon />
      </button>
      <button class="icon-btn find-next" title="Next (Enter)" aria-label="Next match" disabled={!props.pos.total} onClick={() => props.onStep(1)}>
        <ChevronIcon />
      </button>
      <button class="icon-btn" title="Close (Esc)" aria-label="Close find" onClick={() => props.onClose()}>
        <CloseIcon />
      </button>
    </div>
  );
}

/** Find in the open message (Ctrl/⌘+F): over the reader pane's top right corner. */
export function FindBar() {
  const close = () => {
    closeFind();
    // Back to the message, so the keys act on it again.
    document.querySelector<HTMLElement>('.pane-reader .reader, .pane-reader .conv-scroll')?.focus({ preventScroll: true });
  };
  return <FindField label="Find in message" text={findText()} onText={setFindText} pos={findPos()} onStep={findStep} onClose={close} />;
}
