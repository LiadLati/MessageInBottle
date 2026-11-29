// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as FormatModule from '../lib/format.js';
import type * as SceneModule from './ShoreScene.js';

// The release whatever the 3D scene does. The release request is made once by the Write screen
// before this mounts; here the sequence only presents its outcome. A scene that fails, stops or
// never draws must neither hide that outcome nor ask for anything to be sent again.

const scene = vi.hoisted(() => ({
  onStatus: null as null | ((s: SceneModule.SceneStatus) => void),
  onController: null as null | ((c: SceneModule.ThrowController | null) => void),
  seeks: [] as number[],
}));
vi.mock('./ShoreScene.js', async (actual) => {
  const real = await actual<typeof SceneModule>();
  return {
    ...real,
    ShoreScene: (props: {
      onStatus?: (s: SceneModule.SceneStatus) => void;
      onController?: (c: SceneModule.ThrowController | null) => void;
    }) => {
      scene.onStatus = props.onStatus ?? null;
      scene.onController = props.onController ?? null;
      return <div data-testid="scene" />;
    },
  };
});
vi.mock('../lib/format.js', async (actual) => ({
  ...(await actual<typeof FormatModule>()),
  prefersReducedMotion: () => false,
}));

import { FALLBACK_CONTINUE_MS } from './ReleaseFallback.js';
import { ReleaseSequence, SCENE_WAIT_MS, type ReleaseStatus } from './ReleaseSequence.js';

let frames: Array<(t: number) => void> = [];
let now = 0;
function runFrames(n: number, stepMs = 100) {
  for (let i = 0; i < n; i++) {
    now += stepMs;
    const queued = frames;
    frames = [];
    act(() => queued.forEach((cb) => cb(now)));
  }
}

function setup(status: ReleaseStatus = 'releasing') {
  const onFinished = vi.fn();
  const onFailed = vi.fn();
  const view = render(
    <ReleaseSequence status={status} onFinished={onFinished} onFailed={onFailed} />,
  );
  const update = (s: ReleaseStatus) =>
    view.rerender(<ReleaseSequence status={s} onFinished={onFinished} onFailed={onFailed} />);
  return { onFinished, onFailed, update };
}
const sceneSays = (s: SceneModule.SceneStatus) =>
  act(() => {
    scene.onStatus?.(s);
  });
const plain = () => screen.queryByText(/release animation is not available/);

beforeEach(() => {
  frames = [];
  now = 0;
  scene.seeks = [];
  vi.stubGlobal('requestAnimationFrame', (cb: (t: number) => void) => frames.push(cb));
  vi.stubGlobal('cancelAnimationFrame', () => {
    frames = [];
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('the release sequence and its scene', () => {
  it('does not run the beats over a scene that has not drawn', () => {
    setup();
    expect(screen.getByText('Down to the water…')).toBeTruthy();
    runFrames(10);
    expect(screen.getByText('0.0s')).toBeTruthy();
    act(() => {
      scene.onController?.({ seek: (t) => scene.seeks.push(t) });
    });
    sceneSays('ready');
    runFrames(10);
    expect(scene.seeks.length).toBeGreaterThan(0);
    expect(screen.queryByText('Down to the water…')).toBeNull();
  });

  it('continues without the scene when it cannot draw, and finishes once the sea has it', () => {
    const { onFinished, onFailed, update } = setup();
    sceneSays('failed');
    expect(plain()).toBeTruthy();
    expect(screen.getByText('Releasing your bottle to the sea…')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Waiting for the sea…' })).toHaveProperty(
      'disabled',
      true,
    );
    update('committed');
    expect(screen.getByText('The sea has it. Your bottle is on its way.')).toBeTruthy();
    act(() => {
      vi.advanceTimersByTime(FALLBACK_CONTINUE_MS);
    });
    expect(onFinished).toHaveBeenCalledTimes(1);
    expect(onFailed).not.toHaveBeenCalled();
  });

  it('continues without the scene when it has not drawn in time', () => {
    setup('committed');
    act(() => {
      vi.advanceTimersByTime(SCENE_WAIT_MS - 1);
    });
    expect(plain()).toBeNull();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(plain()).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Continue to the map' }));
  });

  it('switches to the plain release when the GPU stops the scene mid-throw, keeping the outcome', () => {
    const { onFinished, update } = setup();
    act(() => {
      scene.onController?.({ seek: (t) => scene.seeks.push(t) });
    });
    sceneSays('ready');
    runFrames(15);
    update('committed');
    sceneSays('lost');
    expect(plain()).toBeTruthy();
    expect(screen.getByText('The sea has it. Your bottle is on its way.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Continue to the map' }));
    expect(onFinished).toHaveBeenCalledTimes(1);
  });

  it('rewinds to the sealed letter when the server refuses, whatever the scene did', () => {
    const { onFailed, update } = setup();
    sceneSays('failed');
    update('failed');
    expect(onFailed).toHaveBeenCalled();
  });

  it('can be skipped while the scene is still loading', () => {
    const { onFinished, update } = setup();
    update('committed');
    fireEvent.click(screen.getByRole('button', { name: 'skip' }));
    expect(onFinished).toHaveBeenCalledTimes(1);
  });
});
