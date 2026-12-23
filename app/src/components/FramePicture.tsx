import { createSignal, Show } from 'solid-js';
import { cutPicture, framedAt, MAX_ZOOM, type Frame } from '../lib/pictures';
import { t } from '../locales';
import { Modal } from './Modal';

// Which part of a picture a contact gets: dragged and zoomed under a circle. What's in the
// circle's square is cut out here, so Google and Outlook get just that.

const [asked, setAsked] = createSignal<{ img: HTMLImageElement; done: (picture: string | null) => void } | null>(null);

/** Ask which part of `img` to use: that part as a JPEG (data: URL), or null when canceled. */
export function framePicture(img: HTMLImageElement): Promise<string | null> {
  return new Promise((resolve) => {
    asked()?.done(null);
    setAsked({
      img,
      done: (picture) => {
        setAsked(null);
        resolve(picture);
      },
    });
  });
}

export function FramePictureHost() {
  return (
    <Show when={asked()} keyed>
      {(a) => <FramePicture img={a.img} done={a.done} />}
    </Show>
  );
}

/** The stage and the circle on it, in px (as .fp-stage and .fp-circle). */
const STAGE = 300;
const CIRCLE = 240;

function FramePicture(props: { img: HTMLImageElement; done: (picture: string | null) => void }) {
  const { img } = props;
  const [frame, setFrame] = createSignal<Frame>(framedAt(img, { x: img.naturalWidth / 2, y: img.naturalHeight / 2, zoom: 1 }));
  /** Screen px for each of the picture's. */
  const scale = () => (CIRCLE / Math.min(img.naturalWidth, img.naturalHeight)) * frame().zoom;
  /** The picture moved by this much on screen. */
  const move = (dx: number, dy: number) => setFrame((f) => framedAt(img, { ...f, x: f.x - dx / scale(), y: f.y - dy / scale() }));
  const zoomTo = (zoom: number) => setFrame((f) => framedAt(img, { ...f, zoom }));
  let from: { x: number; y: number } | null = null;
  const STEPS: Record<string, [number, number]> = { ArrowLeft: [-8, 0], ArrowRight: [8, 0], ArrowUp: [0, -8], ArrowDown: [0, 8] };
  return (
    <Modal label={t('addressBook.framePhoto')} class="frame-picture" onClose={() => props.done(null)} onBackdrop={false} onKeyDown={(e) => e.stopPropagation()}>
      <h2 class="prompt-title">{t('addressBook.framePhoto')}</h2>
      <div
        class="fp-stage"
        tabIndex={0}
        role="img"
        aria-label={t('addressBook.framePhotoHint')}
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          from = { x: e.clientX, y: e.clientY };
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerMove={(e) => {
          if (!from) return;
          move(e.clientX - from.x, e.clientY - from.y);
          from = { x: e.clientX, y: e.clientY };
        }}
        onPointerUp={() => (from = null)}
        onPointerCancel={() => (from = null)}
        onWheel={(e) => {
          e.preventDefault();
          zoomTo(frame().zoom * Math.exp(-(e.deltaMode ? e.deltaY * 16 : e.deltaY) / 400));
        }}
        onKeyDown={(e) => {
          const step = STEPS[e.key];
          if (!step) return;
          e.preventDefault();
          move(...step);
        }}
      >
        <img
          src={img.src}
          alt=""
          draggable={false}
          style={{
            width: `${img.naturalWidth * scale()}px`,
            height: `${img.naturalHeight * scale()}px`,
            left: `${STAGE / 2 - frame().x * scale()}px`,
            top: `${STAGE / 2 - frame().y * scale()}px`,
          }}
        />
        <div class="fp-circle" />
      </div>
      <input
        class="fp-zoom"
        type="range"
        min="0"
        max="1"
        step="0.01"
        aria-label={t('addressBook.zoomPhoto')}
        title={t('addressBook.zoomPhoto')}
        value={Math.log(frame().zoom) / Math.log(MAX_ZOOM)}
        onInput={(e) => zoomTo(MAX_ZOOM ** e.currentTarget.valueAsNumber)}
      />
      <p class="fp-hint">{t('addressBook.framePhotoHint')}</p>
      <div class="form-actions">
        <button class="btn secondary" onClick={() => props.done(null)}>
          {t('common.cancel')}
        </button>
        <button class="btn primary" ref={(el) => queueMicrotask(() => el.focus())} onClick={() => props.done(cutPicture(img, frame()))}>
          {t('addressBook.usePhoto')}
        </button>
      </div>
    </Modal>
  );
}
