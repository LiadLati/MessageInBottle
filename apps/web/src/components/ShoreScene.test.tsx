// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import * as THREE from 'three';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as FormatModule from '../lib/format.js';

// The scene's lifecycle with the real scene graph (three.js geometry, materials, the scene's own
// frame code) and a stand-in for the parts that need a GPU: the WebGL renderer, the texture
// loader and the environment generator. What is checked is what the person sees: whether a
// frame is on screen, whether the notice shows, and that nothing keeps running or leaks.
// Real rendering is exercised in the browser tests (apps/e2e/tests/scenes.spec.ts).

const h = vi.hoisted(() => ({
  renderers: [] as Array<{
    canvas: HTMLCanvasElement;
    renders: number;
    disposed: boolean;
    forcedLoss: boolean;
  }>,
  loads: [] as Array<{ url: string; onLoad: (t: unknown) => void; onError: () => void }>,
  failCreate: false,
  renderError: null as Error | null,
  support: { available: true, renderer: 'Test GPU', constrained: false },
  reduced: false,
}));

vi.mock('three', async (importOriginal) => {
  const actual = await importOriginal<typeof THREE>();
  class FakeRenderer {
    shadowMap = { enabled: false, type: 0 };
    toneMapping = 0;
    toneMappingExposure = 1;
    outputColorSpace = '';
    canvas: HTMLCanvasElement;
    renders = 0;
    disposed = false;
    forcedLoss = false;
    constructor(o: { canvas: HTMLCanvasElement }) {
      if (h.failCreate) throw new Error('Error creating WebGL context.');
      this.canvas = o.canvas;
      h.renderers.push(this);
    }
    setPixelRatio() {}
    setSize() {}
    render() {
      if (h.renderError) throw h.renderError;
      this.renders++;
    }
    dispose() {
      this.disposed = true;
    }
    forceContextLoss() {
      this.forcedLoss = true;
    }
  }
  class FakeLoader {
    load(url: string, onLoad: (t: unknown) => void, _p: unknown, onError: () => void) {
      h.loads.push({ url, onLoad, onError });
    }
  }
  class FakePMREM {
    fromEquirectangular() {
      return { texture: new actual.Texture(), dispose() {} };
    }
    dispose() {}
  }
  return {
    ...actual,
    WebGLRenderer: FakeRenderer,
    TextureLoader: FakeLoader,
    PMREMGenerator: FakePMREM,
  };
});
vi.mock('../lib/webgl.js', () => ({ webglSupport: () => h.support }));
vi.mock('../lib/format.js', async (actual) => ({
  ...(await actual<typeof FormatModule>()),
  prefersReducedMotion: () => h.reduced,
}));

import { ShoreScene, TEXTURE_WAIT_MS, type SceneStatus } from './ShoreScene.js';

// Animation frames run only when the test says so.
let frameQueue: Array<() => void> = [];
function runFrames(n: number) {
  for (let i = 0; i < n; i++) {
    const queued = frameQueue;
    frameQueue = [];
    act(() => queued.forEach((cb) => cb()));
  }
}
const essential = ['sky-dusk', 'sand-dry', 'sand-wet', 'foam', 'cloud-sprite'];
// Answers the pending texture requests (from index `from` on) that match, with textures whose
// disposal is observed.
function deliver(match: (url: string) => boolean, how: 'load' | 'error' = 'load', from = 0) {
  const disposals: Array<ReturnType<typeof vi.fn>> = [];
  for (const l of h.loads.slice(from).filter((x) => match(x.url))) {
    if (how === 'error') l.onError();
    else {
      const t = new THREE.Texture();
      const dispose = vi.fn();
      t.dispose = dispose;
      disposals.push(dispose);
      l.onLoad(t);
    }
  }
  return disposals;
}
const settle = () => act(async () => {});
const state = () => document.querySelector('.shore-scene')?.getAttribute('data-scene-state');
const renderer = () => h.renderers.at(-1)!;

beforeEach(() => {
  h.renderers.length = 0;
  h.loads.length = 0;
  h.failCreate = false;
  h.renderError = null;
  h.support = { available: true, renderer: 'Test GPU', constrained: false };
  h.reduced = false;
  frameQueue = [];
  vi.stubGlobal('requestAnimationFrame', (cb: () => void) => frameQueue.push(cb));
  vi.stubGlobal('cancelAnimationFrame', () => {
    frameQueue = [];
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('textures', () => {
  it('draws the first frame without waiting for the storm textures', async () => {
    render(<ShoreScene mode="sea" />);
    await settle();
    expect(state()).toBe('loading');
    deliver((u) => essential.some((e) => u.includes(e)));
    await settle();
    // The storm sky, storm clouds and spray have not arrived; the scene is on screen anyway.
    expect(h.loads.filter((l) => /storm|spray/.test(l.url))).toHaveLength(3);
    expect(state()).toBe('ready');
    expect(document.querySelector('.shore-scene')?.classList.contains('ready')).toBe(true);
    expect(renderer().renders).toBe(1);
  });

  it('draws after a bounded wait when textures stall, and puts a late texture in place', async () => {
    render(<ShoreScene mode="shore" />);
    await settle();
    await act(() => vi.advanceTimersByTimeAsync(TEXTURE_WAIT_MS - 1));
    expect(state()).toBe('loading');
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(state()).toBe('ready');
    const before = renderer().renders;
    // The sand arrives late: it is used, and drawn by the running loop.
    const [sandDisposed] = deliver((u) => u.includes('sand-dry'));
    runFrames(1);
    expect(renderer().renders).toBeGreaterThan(before);
    expect(sandDisposed).not.toHaveBeenCalled();
  });

  it('draws at once when every texture fails', async () => {
    render(<ShoreScene mode="shore" />);
    await settle();
    deliver(() => true, 'error');
    await settle();
    expect(state()).toBe('ready');
  });

  it('releases a texture that arrives after the scene has gone', async () => {
    const { unmount } = render(<ShoreScene mode="sea" />);
    await settle();
    const r = renderer();
    unmount();
    expect(r.disposed).toBe(true);
    expect(r.forcedLoss).toBe(true);
    expect(r.canvas.isConnected).toBe(false);
    const late = deliver(() => true);
    expect(late.length).toBeGreaterThan(0);
    for (const disposed of late) expect(disposed).toHaveBeenCalled();
    expect(r.renders).toBe(0);
    await act(() => vi.advanceTimersByTimeAsync(TEXTURE_WAIT_MS * 2));
    expect(r.renders).toBe(0);
  });
});

describe('initialisation and the first frame', () => {
  it('shows a readable notice, not an invisible canvas, when the first frame throws', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.renderError = new Error('shader compile failed');
    const statuses: SceneStatus[] = [];
    render(<ShoreScene mode="sea" onStatus={(s) => statuses.push(s)} />);
    await settle();
    deliver(() => true);
    await settle();
    expect(state()).toBe('failed');
    expect(statuses.at(-1)).toBe('failed');
    expect(screen.getByRole('status').textContent).toMatch(
      /live view of the sea could not be drawn/,
    );
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
    // Everything that was created is released, and the canvas is gone.
    expect(renderer().disposed).toBe(true);
    expect(renderer().canvas.isConnected).toBe(false);
    expect(errors).toHaveBeenCalled();
  });

  it('shows the notice when no WebGL context can be created', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    h.failCreate = true;
    render(<ShoreScene mode="shore" />);
    await settle();
    expect(state()).toBe('failed');
    expect(screen.getByRole('status').textContent).toMatch(/3D shore could not be drawn/);
    expect(document.querySelector('.shore-scene canvas')).toBeNull();
  });

  it('explains a device without WebGL and offers no pointless retry', async () => {
    h.support = { available: false, renderer: '', constrained: false };
    render(<ShoreScene mode="sea" />);
    await settle();
    expect(screen.getByRole('status').textContent).toMatch(/needs WebGL/);
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  });

  it('"Try again" rebuilds the scene from scratch', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    h.renderError = new Error('boom');
    render(<ShoreScene mode="shore" />);
    await settle();
    deliver(() => true);
    await settle();
    expect(state()).toBe('failed');
    h.renderError = null;
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await settle();
    expect(h.renderers).toHaveLength(2);
    deliver((u) => essential.some((e) => u.includes(e)));
    await settle();
    expect(state()).toBe('ready');
  });
});

describe('graphics context loss', () => {
  async function readyScene(mode: 'sea' | 'shore' = 'sea') {
    render(<ShoreScene mode={mode} />);
    await settle();
    deliver(() => true);
    await settle();
    expect(state()).toBe('ready');
    return renderer();
  }

  it('stops drawing, says so, and rebuilds when the context comes back', async () => {
    const r = await readyScene();
    runFrames(3);
    const drawn = r.renders;
    const lost = new Event('webglcontextlost', { cancelable: true });
    act(() => {
      r.canvas.dispatchEvent(lost);
    });
    await settle();
    // preventDefault tells the browser the page wants the context back.
    expect(lost.defaultPrevented).toBe(true);
    expect(state()).toBe('lost');
    expect(screen.getByRole('status').textContent).toMatch(/graphics were reset/);
    runFrames(5);
    expect(r.renders).toBe(drawn);
    expect(frameQueue).toHaveLength(0);

    const from = h.loads.length;
    act(() => {
      r.canvas.dispatchEvent(new Event('webglcontextrestored'));
    });
    await settle();
    expect(h.renderers).toHaveLength(2);
    // The old scene is gone, and the context the GPU handed back is released, not kept.
    expect(r.disposed).toBe(true);
    expect(r.forcedLoss).toBe(true);
    deliver(() => true, 'load', from);
    await settle();
    expect(state()).toBe('ready');
  });

  it('leaves a context that stays lost alone when the scene closes', async () => {
    const r = await readyScene();
    act(() => {
      r.canvas.dispatchEvent(new Event('webglcontextlost', { cancelable: true }));
    });
    await settle();
    cleanup();
    expect(r.disposed).toBe(true);
    expect(r.forcedLoss).toBe(false);
  });

  it('rebuilds after a restored context at most twice per visit', async () => {
    await readyScene('shore');
    for (let i = 0; i < 4; i++) {
      const r = renderer();
      act(() => {
        r.canvas.dispatchEvent(new Event('webglcontextlost', { cancelable: true }));
        r.canvas.dispatchEvent(new Event('webglcontextrestored'));
      });
      await settle();
    }
    expect(h.renderers).toHaveLength(3);
  });
});

describe('the frame loop', () => {
  it('keeps a single loop across hide and show', async () => {
    render(<ShoreScene mode="sea" />);
    await settle();
    deliver(() => true);
    await settle();
    let hidden = false;
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
    for (let i = 0; i < 3; i++) {
      hidden = true;
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      expect(frameQueue).toHaveLength(0);
      hidden = false;
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
        document.dispatchEvent(new Event('visibilitychange'));
      });
      expect(frameQueue).toHaveLength(1);
    }
    Reflect.deleteProperty(document, 'hidden');
  });

  it('under reduced motion draws one frame and holds it, and redraws on a weather change', async () => {
    h.reduced = true;
    const { rerender } = render(<ShoreScene mode="sea" weather="calm" />);
    await settle();
    deliver(() => true);
    await settle();
    expect(state()).toBe('ready');
    const r = renderer();
    expect(r.renders).toBe(1);
    runFrames(5);
    expect(r.renders).toBe(1);
    rerender(<ShoreScene mode="sea" weather="storm" />);
    await settle();
    expect(r.renders).toBe(2);
  });

  it('records the frames actually drawn on the host element', async () => {
    render(<ShoreScene mode="shore" />);
    await settle();
    deliver(() => true);
    await settle();
    runFrames(4);
    const host = document.querySelector<HTMLElement>('.shore-scene')!;
    expect(Number(host.dataset.sceneFrames)).toBe(renderer().renders);
    expect(host.dataset.sceneQuality).toBe('high');
  });

  it('starts on the low tier on a software or emulated GPU', async () => {
    h.support = { available: true, renderer: 'SwiftShader', constrained: true };
    render(<ShoreScene mode="shore" />);
    await settle();
    expect(document.querySelector<HTMLElement>('.shore-scene')!.dataset.sceneQuality).toBe('low');
  });
});
