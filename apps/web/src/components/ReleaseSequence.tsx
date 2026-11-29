import { useCallback, useEffect, useRef, useState } from 'react';
import { prefersReducedMotion } from '../lib/format.js';
import { useModalKeys } from '../lib/modal.js';
import { ReleaseFallback, type ReleaseStatus } from './ReleaseFallback.js';
import {
  ShoreScene,
  THROW_BEATS,
  THROW_TOTAL_S,
  type SceneStatus,
  type ThrowController,
} from './ShoreScene.js';

export type { ReleaseStatus };

// How long the release waits for the scene's first frame before it continues without it. The
// scene itself gives up on slow textures well before this (TEXTURE_WAIT_MS).
export const SCENE_WAIT_MS = 7000;

interface Props {
  status: ReleaseStatus;
  onFinished: () => void;
  onFailed: () => void;
}

// The nine-beat release (ANIMATION_STORYBOARD.md §A). The release request runs independently of
// playback: the sequence may finish before the server answers, in which case it holds on the
// floating frame; the map appears only on commit; a failure rewinds to the sealed letter.
//
// The clock starts only once the scene has drawn its first frame, so nobody watches beats over
// an empty sky. If the scene cannot draw, stops drawing, or has not drawn within SCENE_WAIT_MS,
// the release continues without it (ReleaseFallback): same request, same outcome.
export function ReleaseSequence({ status, onFinished, onFailed }: Props) {
  const [scene, setScene] = useState<'waiting' | 'ready' | 'unavailable'>('waiting');
  useEffect(() => {
    if (scene !== 'waiting') return;
    const id = setTimeout(() => setScene('unavailable'), SCENE_WAIT_MS);
    return () => clearTimeout(id);
  }, [scene]);
  const onSceneStatus = useCallback((s: SceneStatus) => {
    if (s === 'ready') setScene((prev) => (prev === 'waiting' ? 'ready' : prev));
    if (s === 'failed' || s === 'lost') setScene('unavailable');
  }, []);
  if (scene === 'unavailable') {
    return <ReleaseFallback status={status} onFinished={onFinished} onFailed={onFailed} />;
  }
  return (
    <AnimatedRelease
      status={status}
      onFinished={onFinished}
      onFailed={onFailed}
      armed={scene === 'ready'}
      onSceneStatus={onSceneStatus}
    />
  );
}

function AnimatedRelease({
  status,
  onFinished,
  onFailed,
  armed,
  onSceneStatus,
}: Props & { armed: boolean; onSceneStatus: (s: SceneStatus) => void }) {
  const [t, setT] = useState(0);
  const [done, setDone] = useState(false);
  const controllerRef = useRef<ThrowController | null>(null);
  const startRef = useRef<number | null>(null);
  const [reduced] = useState(() => prefersReducedMotion());
  useEffect(() => {
    if (done || !armed) return;
    let raf = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (reduced) {
      // Three stills — sealed, in the air, floating — with the same copy and server calls.
      const stills = [1.3, 2.1, 3.2];
      let i = 0;
      const step = () => {
        const v = stills[i]!;
        setT(v);
        controllerRef.current?.seek(v);
        i++;
        if (i < stills.length) timer = setTimeout(step, 900);
        else timer = setTimeout(() => setDone(true), 900);
      };
      step();
      return () => clearTimeout(timer);
    }
    const tick = (now: number) => {
      if (startRef.current === null) startRef.current = now;
      const v = Math.min(THROW_TOTAL_S, (now - startRef.current) / 1000);
      setT(v);
      controllerRef.current?.seek(v);
      if (v < THROW_TOTAL_S) raf = requestAnimationFrame(tick);
      else setDone(true);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [done, reduced, armed]);

  useEffect(() => {
    if (status === 'failed') onFailed();
  }, [status, onFailed]);

  useEffect(() => {
    if (done && status === 'committed') onFinished();
  }, [done, status, onFinished]);

  // A real modal (audit A11Y-011): focus starts on Skip, Escape skips, Tab stays inside.
  const rootRef = useRef<HTMLDivElement>(null);
  const skipRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    skipRef.current?.focus();
  }, []);

  const skip = () => {
    setDone(true);
    controllerRef.current?.seek(THROW_TOTAL_S);
    setT(THROW_TOTAL_S);
  };
  useModalKeys(rootRef, skip);

  const beatIndex = Math.max(
    0,
    THROW_BEATS.findIndex(
      (b, i) => t >= b.at && (THROW_BEATS[i + 1] ? t < THROW_BEATS[i + 1]!.at : true),
    ),
  );
  const beat = THROW_BEATS[beatIndex]!;
  const waiting = done && status === 'releasing';

  return (
    <div
      ref={rootRef}
      className="world-screen"
      role="dialog"
      aria-modal="true"
      aria-label="Releasing the bottle"
      tabIndex={-1}
      onClick={skip}
    >
      <div className="world-layer">
        <ShoreScene
          mode="throw"
          showFallback={false}
          onStatus={onSceneStatus}
          onController={(c) => {
            controllerRef.current = c;
          }}
        />
      </div>
      <div className="scrim scrim-throw" />
      <div className="beat-title">
        <div className="t-eyebrow">
          Beat {String(beatIndex + 1).padStart(2, '0')} of{' '}
          {String(THROW_BEATS.length).padStart(2, '0')}
        </div>
        <div className="t-beat">
          {!armed ? 'Down to the water…' : waiting ? 'Waiting for the sea…' : beat.title}
        </div>
      </div>
      <div className="transport" onClick={(e) => e.stopPropagation()}>
        <div className="status">
          <span className="pulse-dot" aria-hidden />
          <span className="grow" role="status">
            {status === 'committed' ? 'The sea has it.' : 'Releasing to the sea…'}
          </span>
          <span className="t-numeric" style={{ color: 'rgba(255,248,236,.7)' }}>
            {t.toFixed(1)}s
          </span>
        </div>
        <div className="ticks" aria-hidden>
          {THROW_BEATS.map((b, i) => (
            <span key={b.name} className={i <= beatIndex ? 'done' : ''} />
          ))}
        </div>
        <div className="footer">
          <span>
            {THROW_BEATS.slice(0, 5)
              .map((b) => b.name)
              .join(' · ')}
          </span>
          <button ref={skipRef} type="button" onClick={skip} disabled={done}>
            skip
          </button>
        </div>
      </div>
    </div>
  );
}
