import { useEffect, useRef } from 'react';
import { useModalKeys } from '../lib/modal.js';

export type ReleaseStatus = 'releasing' | 'committed' | 'failed';

interface Props {
  status: ReleaseStatus;
  onFinished: () => void;
  onFailed: () => void;
}

// How long "The sea has it" stays before the map, when nothing is animating.
export const FALLBACK_CONTINUE_MS = 1800;

// The release without the 3D scene: shown when the scene cannot draw, stops drawing, or the
// release chunk itself cannot load. It reports the same server outcome as the animated sequence
// and never sends anything itself: the release request was made once, before either view.
export function ReleaseFallback({ status, onFinished, onFailed }: Props) {
  const rootRef = useRef<HTMLDivElement>(null);
  const continueRef = useRef<HTMLButtonElement>(null);
  useModalKeys(rootRef, () => {
    if (status === 'committed') onFinished();
  });

  useEffect(() => {
    rootRef.current?.focus();
  }, []);
  useEffect(() => {
    if (status === 'failed') onFailed();
    if (status !== 'committed') return;
    continueRef.current?.focus();
    const id = setTimeout(onFinished, FALLBACK_CONTINUE_MS);
    return () => clearTimeout(id);
  }, [status, onFinished, onFailed]);

  return (
    <div
      ref={rootRef}
      className="world-screen release-fallback"
      role="dialog"
      aria-modal="true"
      aria-label="Releasing the bottle"
      tabIndex={-1}
    >
      <div className="release-fallback-card glass-panel stack">
        <p className="t-eyebrow">Release</p>
        <p className="t-display-sm" role="status">
          {status === 'committed'
            ? 'The sea has it. Your bottle is on its way.'
            : 'Releasing your bottle to the sea…'}
        </p>
        <p className="secondary">
          The release animation is not available on this device. Your bottle is sent exactly as it
          would be with it.
        </p>
        <button
          ref={continueRef}
          type="button"
          className="btn-primary"
          disabled={status !== 'committed'}
          onClick={onFinished}
        >
          {status === 'committed' ? 'Continue to the map' : 'Waiting for the sea…'}
        </button>
      </div>
    </div>
  );
}
