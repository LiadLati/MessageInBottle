import { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { prefersReducedMotion } from '../lib/format.js';
import { webglSupport } from '../lib/webgl.js';

export type SceneMode = 'shore' | 'throw' | 'sea';

export interface ThrowController {
  // Seconds into the one-shot release timeline; the parent drives it so UI beats stay in sync.
  seek(t: number): void;
}

export type SceneWeather = 'calm' | 'storm';

interface Props {
  mode: SceneMode;
  showBottle?: boolean;
  // Cosmetic only. Terrain, coastline, rocks, shells, grass, the bottle transform and the
  // camera are identical in both states — storm changes materials, lights, fog and the
  // rain/spray/cloud groups and nothing else (weather handoff v1.1 · IMPLEMENTATION.md).
  weather?: SceneWeather;
  // Sea mode only: daytime or night-time lighting over the same water and sky.
  phase?: 'day' | 'night';
  onReady?: () => void;
  onController?: (c: ThrowController | null) => void;
  // Every change of what the scene shows: drawing, unavailable, or stopped by the GPU.
  onStatus?: (status: SceneStatus) => void;
  // Whether the scene shows its own "unavailable" notice. The release sequence shows its own.
  showFallback?: boolean;
}

// loading: nothing drawn yet (the poster shows). ready: the first frame is on screen.
// failed: the scene cannot draw on this device. lost: the GPU took its context away.
export type SceneStatus = 'loading' | 'ready' | 'failed' | 'lost';

// Progressive quality. Every tier is the same real-time scene with the same sky reflections
// (without them the water reads as black); lower tiers drop pixel density, antialiasing, the
// shadow and glass-transmission passes and mesh density. Measured: docs/ANDROID.md, "3D scenes".
export type SceneQuality = 'high' | 'medium' | 'low';
const QUALITIES: SceneQuality[] = ['high', 'medium', 'low'];

interface Tier {
  pixelRatio: number;
  antialias: boolean;
  shadows: boolean;
  transmission: boolean;
  seaSegments: number;
  shoreSegments: number;
  rainSegments: number;
}

export function tierFor(quality: SceneQuality, wide: boolean, dpr: number): Tier {
  const ratio = dpr || 1;
  switch (quality) {
    case 'high':
      return {
        pixelRatio: Math.min(ratio, 2),
        antialias: true,
        shadows: true,
        transmission: true,
        seaSegments: wide ? 150 : 110,
        shoreSegments: 96,
        rainSegments: 1700,
      };
    case 'medium':
      return {
        pixelRatio: Math.min(ratio, 1.5),
        antialias: false,
        shadows: true,
        transmission: true,
        seaSegments: wide ? 110 : 80,
        shoreSegments: 72,
        rainSegments: 1100,
      };
    default:
      return {
        pixelRatio: 1,
        antialias: false,
        shadows: false,
        transmission: false,
        seaSegments: 64,
        shoreSegments: 56,
        rainSegments: 700,
      };
  }
}

// The starting tier: an override for comparing tiers on one device (set in DevTools as
// `window.__SEAYOU_SCENE_QUALITY__ = 'high'` and reopen the scene; nothing is stored), otherwise
// low on a software or emulated GPU and high everywhere else. A slow device then steps down on
// its own (measureFrame in createScene).
export function initialQuality(constrained: boolean): SceneQuality {
  const forced = (window as { __SEAYOU_SCENE_QUALITY__?: unknown }).__SEAYOU_SCENE_QUALITY__;
  if (forced === 'high' || forced === 'medium' || forced === 'low') return forced;
  return constrained ? 'low' : 'high';
}

// The first frame waits at most this long for the essential textures; the scene is procedural
// and draws without them, and a texture that arrives later is put in place then.
export const TEXTURE_WAIT_MS = 4000;
// Median frame interval above which the scene steps down a tier (under 20 frames a second).
const SLOW_FRAME_MS = 50;
const FRAME_WINDOW = 12;
// A context the GPU restores is rebuilt this many times per visit, no more.
const MAX_AUTO_RESTORES = 2;

const TEX = {
  skyShore: '/textures/sky-dusk-equirect-1024x512.png',
  skyThrow: '/textures/sky-golden-equirect-1024x512.png',
  skyStorm: '/textures/sky-storm-equirect-1024x512.png',
  sand: '/textures/sand-dry-512.png',
  sandWet: '/textures/sand-wet-256.png',
  foam: '/textures/foam-512x256.png',
  cloud: '/textures/cloud-sprite-256.png',
  cloudStorm: '/textures/cloud-storm-sprite-256.png',
  spray: '/textures/spray-sheet-sprite-256.png',
};

// The two weather parameter sets (DESIGN_TOKENS.json → three.calm / three.storm). Switching
// between them lerps values only: nothing is allocated, added or removed at switch time.
const WEATHER = {
  calm: {
    exposure: 0.92,
    sun: { color: 0xffe0b8, intensity: 3.1 },
    hemi: { intensity: 1.1 },
    fog: { color: 0x466a76, near: 200, far: 680 },
    water: { color: 0x08293a, roughness: 0.14, clearcoat: 0.45, clearcoatRoughness: 0.12 },
    waveAmplitude: 1,
    waveSpeed: 1,
    foamOpacity: 0.5,
    foamSurgeHz: 0.35,
    foamTravel: 2.6,
    wetRoughness: 0.35,
    sandTint: 0xffffff,
    wetTint: 0xffffff,
    cloudOpacity: 0.55,
    cloudTint: 0xffffff,
    stormCloudOpacity: 0,
    cloudDrift: 0.012,
    birdOpacity: 0.55,
    rainOpacity: 0,
    sprayOpacity: 0,
  },
  storm: {
    exposure: 1.02,
    sun: { color: 0xc4d2d2, intensity: 1.15 },
    hemi: { intensity: 1.95 },
    fog: { color: 0x4d5f66, near: 120, far: 520 },
    water: { color: 0x27505c, roughness: 0.42, clearcoat: 0.28, clearcoatRoughness: 0.3 },
    waveAmplitude: 2.5,
    waveSpeed: 1.5,
    foamOpacity: 0.72,
    foamSurgeHz: 0.62,
    foamTravel: 4.4,
    wetRoughness: 0.16,
    sandTint: 0xb7ad99,
    wetTint: 0x8d9490,
    cloudOpacity: 0.2,
    cloudTint: 0x7d8b90,
    stormCloudOpacity: 0.85,
    cloudDrift: 0.06,
    birdOpacity: 0,
    rainOpacity: 0.46,
    sprayOpacity: 0.34,
  },
} as const;

// 4s cross-weather blend (ANIMATION_STORYBOARD.md §C); reduced motion cuts to a single frame.
const NIGHT_HAZE = new THREE.Color(0x152b35);
const WEATHER_BLEND_S = 4;
// Reduced motion keeps the rain legible as a static field at 22%.
const REDUCED_RAIN_OPACITY = 0.22;
const SPRAY_SPRITES = 7;
const STORM_CLOUDS = 11;

// Release timeline (ANIMATION_STORYBOARD.md §A), seconds.
export const THROW_TOTAL_S = 4.3;
export const THROW_BEATS = [
  { at: 0.0, name: 'roll', title: 'The letter rolls' },
  { at: 0.5, name: 'insert', title: 'Into the glass' },
  { at: 1.1, name: 'cork', title: 'Sealed' },
  { at: 1.4, name: 'wind-up', title: 'A deep breath' },
  { at: 1.75, name: 'throw', title: 'It leaves your hand' },
  { at: 2.45, name: 'splash', title: 'The sea takes it' },
  { at: 3.0, name: 'floating', title: 'Afloat' },
  { at: 3.4, name: 'pull-back', title: 'Out to sea' },
  { at: 4.3, name: 'map', title: 'Charted' },
] as const;

function makeBottle(
  env: THREE.Texture | null,
  transmissive: boolean,
): {
  group: THREE.Group;
  cork: THREE.Mesh;
  paper: THREE.Mesh;
  glass: THREE.MeshPhysicalMaterial;
} {
  const group = new THREE.Group();
  const profile = [
    [0, 0],
    [0.085, 0],
    [0.092, 0.015],
    [0.092, 0.17],
    [0.086, 0.2],
    [0.05, 0.245],
    [0.041, 0.27],
    [0.045, 0.3],
    [0.041, 0.305],
  ].map(([x, y]) => new THREE.Vector2(x, y));
  const glass = new THREE.MeshPhysicalMaterial({
    color: 0xd9efe9,
    roughness: 0.04,
    metalness: 0,
    transmission: 1,
    thickness: 0.22,
    ior: 1.48,
    transparent: true,
    clearcoat: 1,
    clearcoatRoughness: 0.05,
    envMapIntensity: 1.6,
    side: THREE.DoubleSide,
  });
  if (env) glass.envMap = env;
  setTransmission(glass, transmissive, 1);
  const body = new THREE.Mesh(new THREE.LatheGeometry(profile, 48), glass);
  body.castShadow = true;
  group.add(body);
  const paper = new THREE.Mesh(
    new THREE.CylinderGeometry(0.045, 0.045, 0.17, 20, 1, true),
    new THREE.MeshStandardMaterial({ color: 0xefe0bd, roughness: 0.92, side: THREE.DoubleSide }),
  );
  paper.position.set(0, 0.095, 0);
  paper.rotation.z = 0.12;
  group.add(paper);
  const cork = new THREE.Mesh(
    new THREE.CylinderGeometry(0.043, 0.04, 0.055, 20),
    new THREE.MeshStandardMaterial({ color: 0xc19a63, roughness: 0.85 }),
  );
  cork.position.set(0, 0.318, 0);
  group.add(cork);
  return { group, cork, paper, glass };
}

function rock(size: number): THREE.Mesh {
  const geo = new THREE.IcosahedronGeometry(size, 1);
  const p = geo.attributes.position as THREE.BufferAttribute;
  for (let i = 0; i < p.count; i++) {
    p.setXYZ(
      i,
      p.getX(i) * (1 + (Math.random() - 0.5) * 0.45),
      p.getY(i) * (1 + (Math.random() - 0.5) * 0.35),
      p.getZ(i) * (1 + (Math.random() - 0.5) * 0.45),
    );
  }
  geo.computeVertexNormals();
  const m = new THREE.Mesh(
    geo,
    new THREE.MeshStandardMaterial({ color: 0x4a4740, roughness: 0.95 }),
  );
  m.castShadow = true;
  m.receiveShadow = true;
  return m;
}

// Glass without the transmission pass (lower tiers): the same material, drawn as tinted
// transparency in the main pass instead of refracting a second render of the scene.
function setTransmission(m: THREE.MeshPhysicalMaterial, on: boolean, full: number) {
  m.transmission = on ? full : 0;
  m.opacity = on ? 1 : 0.42;
  m.needsUpdate = true;
}

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
const smooth = (v: number) => {
  const t = clamp01(v);
  return t * t * (3 - 2 * t);
};

// Real-time coastal scene ported from the handoff's shore3d.js: displaced water, textured sand
// with a wet band, scrolling foam, rocks, shells, dune grass, drifting clouds, gulls and a
// physically-based glass bottle. The parent owns the throw timeline via seek().
interface SceneOptions {
  mode: SceneMode;
  quality: SceneQuality;
  reduced: boolean;
  weather: () => SceneWeather;
  phase: () => 'day' | 'night';
  showBottle: () => boolean;
  onStatus: (status: SceneStatus) => void;
  onController: (c: ThrowController | null) => void;
  // The GPU handed back a lost context; the owner decides whether to rebuild.
  onRestored: () => void;
  onQuality: (quality: SceneQuality) => void;
  textureWaitMs?: number;
}

export interface SceneHandle {
  // Draw one frame when no loop is running (weather, phase or bottle changed).
  repaint(): void;
  dispose(): void;
}

type WithMaterial = THREE.Object3D & {
  geometry?: THREE.BufferGeometry;
  material?: THREE.Material | THREE.Material[];
};

function forEachMaterial(root: THREE.Object3D, fn: (m: THREE.Material) => void) {
  root.traverse((o) => {
    const m = (o as WithMaterial).material;
    if (m) (Array.isArray(m) ? m : [m]).forEach(fn);
  });
}

// Builds and runs one scene inside `host`. Every way a scene can end (unmount, a failure while
// building or drawing, the GPU taking the context away) goes through the same teardown, which
// stops the loop and releases whatever exists by then; nothing the scene creates outlives it.
export function createScene(host: HTMLElement, opts: SceneOptions): SceneHandle {
  const { mode, reduced } = opts;
  const isThrow = mode === 'throw';
  const isSea = mode === 'sea';
  // Under reduced motion the shore and the sea are drawn once and held; the release is driven
  // frame by frame by its parent.
  const animated = !(reduced && !isThrow);
  const life = {
    disposed: false,
    lost: false,
    // The GPU handed a lost context back: it is live again and must be released on teardown.
    restored: false,
    ready: false,
    rafId: 0,
    pageVisible: !document.hidden,
    inView: true,
    frames: 0,
  };
  const cleanups: Array<() => void> = [];
  const textures = new Set<THREE.Texture>();
  const built: { scene: THREE.Scene | null; envTarget: THREE.WebGLRenderTarget | null } = {
    scene: null,
    envTarget: null,
  };
  let glRenderer: THREE.WebGLRenderer | null = null;
  let frameFn: (() => void) | null = null;
  let repaint = () => {};
  let stepDown: (() => void) | null = null;
  const canvas = document.createElement('canvas');
  host.appendChild(canvas);

  const stopLoop = () => {
    if (life.rafId) cancelAnimationFrame(life.rafId);
    life.rafId = 0;
  };

  const teardown = () => {
    if (life.disposed) return;
    life.disposed = true;
    stopLoop();
    for (const c of cleanups.splice(0)) {
      try {
        c();
      } catch {
        // Already gone.
      }
    }
    built.scene?.traverse((o) => (o as WithMaterial).geometry?.dispose());
    if (built.scene) forEachMaterial(built.scene, (m) => m.dispose());
    for (const t of textures) t.dispose();
    textures.clear();
    built.envTarget?.dispose();
    if (glRenderer) {
      try {
        glRenderer.dispose();
        // Release the GL context explicitly: without this the browser silently evicts the
        // oldest contexts and an earlier canvas (the map) can go black. A lost context has
        // nothing left to release.
        if (!life.lost || life.restored) glRenderer.forceContextLoss();
      } catch {
        // The context is already unusable.
      }
    }
    canvas.remove();
  };

  const fail = (err: unknown) => {
    if (life.disposed) return;
    console.error('[SeaYou scene] the 3D scene cannot be drawn:', err);
    teardown();
    opts.onStatus('failed');
  };

  const handle: SceneHandle = { repaint: () => repaint(), dispose: teardown };

  // Context loss: stop drawing at once (every call would be wasted) and say so. If the GPU hands
  // the context back, the owner rebuilds the scene from scratch rather than patching it.
  const onLost = (e: Event) => {
    e.preventDefault();
    if (life.disposed || life.lost) return;
    life.lost = true;
    stopLoop();
    opts.onStatus('lost');
  };
  const onRestored = () => {
    if (life.disposed) return;
    life.restored = true;
    opts.onRestored();
  };
  canvas.addEventListener('webglcontextlost', onLost);
  canvas.addEventListener('webglcontextrestored', onRestored);
  cleanups.push(() => {
    canvas.removeEventListener('webglcontextlost', onLost);
    canvas.removeEventListener('webglcontextrestored', onRestored);
  });

  // Frame pacing, measured on frames the scene actually drew: the median interval of each
  // window. Below 20 frames a second the scene steps down one tier.
  const intervals: number[] = [];
  let lastFrameAt = 0;
  const measureFrame = (now: number) => {
    if (!animated) return;
    const previous = lastFrameAt;
    lastFrameAt = now;
    // The first frames compile shaders and upload textures; they say nothing about pacing.
    if (!previous || life.frames <= 3) return;
    intervals.push(now - previous);
    // A window is twelve frames, or three seconds' worth when frames are that slow, so a device
    // drawing one frame a second steps down within seconds rather than a minute.
    const spent = intervals.reduce((a, b) => a + b, 0);
    if (intervals.length < FRAME_WINDOW && !(intervals.length >= 4 && spent >= 3000)) return;
    const median = [...intervals].sort((a, b) => a - b)[intervals.length >> 1]!;
    intervals.length = 0;
    host.dataset.sceneFps = String(Math.round(1000 / median));
    if (median > SLOW_FRAME_MS) stepDown?.();
  };

  // Draws one frame. False when the scene can no longer draw (and has already said so).
  const renderOnce = (): boolean => {
    if (life.disposed || life.lost || !frameFn) return false;
    try {
      frameFn();
    } catch (err) {
      fail(err);
      return false;
    }
    life.frames++;
    host.dataset.sceneFrames = String(life.frames);
    measureFrame(performance.now());
    return true;
  };
  const active = () =>
    life.ready && !life.disposed && !life.lost && life.pageVisible && life.inView;
  // One loop at most: a frame is requested only when none is pending.
  const schedule = () => {
    if (animated && !life.rafId && active()) life.rafId = requestAnimationFrame(tick);
  };
  const tick = () => {
    life.rafId = 0;
    if (active() && renderOnce()) schedule();
  };
  const resume = () => {
    lastFrameAt = 0;
    schedule();
  };

  let quality = opts.quality;
  const wide = host.clientWidth >= 900;
  const tier = tierFor(quality, wide, window.devicePixelRatio);
  try {
    glRenderer = new THREE.WebGLRenderer({
      canvas,
      antialias: tier.antialias,
      alpha: false,
      powerPreference: quality === 'low' ? 'default' : 'high-performance',
    });
  } catch (err) {
    fail(err);
    return handle;
  }

  try {
    const renderer = glRenderer;
    const glassMats: Array<{ m: THREE.MeshPhysicalMaterial; full: number }> = [];
    const w = host.clientWidth || 390;
    const h = host.clientHeight || 700;
    renderer.setPixelRatio(tier.pixelRatio);
    renderer.setSize(w, h, false);
    // At sea nothing receives a shadow (the beach is not drawn), so no tier renders a shadow
    // map there: the same picture without a whole extra pass.
    renderer.shadowMap.enabled = tier.shadows && !isSea;
    renderer.shadowMap.type = THREE.PCFShadowMap;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 0.92;
    renderer.outputColorSpace = THREE.SRGBColorSpace;

    const scene = new THREE.Scene();
    // Sea mode (handoff v2.0 · SEA_SCENE.md): the same engine, water, sky, bottle and weather
    // rigs, with the whole beach block hidden and a tighter fog so the water plane's far edge
    // dissolves into the sky instead of showing as a hard band.
    scene.fog = new THREE.Fog(
      isThrow ? 0x8d6f52 : 0x466a76,
      isThrow ? 220 : isSea ? 40 : 200,
      isThrow ? 700 : isSea ? 240 : 680,
    );
    const cam = new THREE.PerspectiveCamera(
      isThrow ? 46 : isSea ? 34 : w >= 900 ? 34 : 40,
      w / h,
      0.1,
      900,
    );
    // Everything that only exists on a shore lives in this group; at sea it is simply not drawn.
    const beach = new THREE.Group();
    beach.visible = !isSea;
    scene.add(beach);

    const sun = new THREE.DirectionalLight(0xffe0b8, 3.1);
    sun.position.set(isThrow ? 40 : -46, 16, -70);
    sun.castShadow = renderer.shadowMap.enabled;
    sun.shadow.mapSize.set(1024, 1024);
    sun.shadow.camera.near = 1;
    sun.shadow.camera.far = 140;
    sun.shadow.camera.left = -30;
    sun.shadow.camera.right = 30;
    sun.shadow.camera.top = 30;
    sun.shadow.camera.bottom = -30;
    scene.add(sun);
    const hemi = new THREE.HemisphereLight(0xbcd8de, 0x6b5b45, 1.1);
    scene.add(hemi);

    // Water
    // At sea the camera sits a metre above the surface, so the water needs short wavelengths and
    // a dense mesh near the bottle; the shore's broad far-off swell would read as a tilting slab.
    // The mesh density is the mobile quality limit (SEA_SCENE.md · Performance).
    const wGeo = isSea
      ? new THREE.PlaneGeometry(320, 320, tier.seaSegments, tier.seaSegments)
      : new THREE.PlaneGeometry(700, 700, tier.shoreSegments, tier.shoreSegments);
    wGeo.rotateX(-Math.PI / 2);
    const water = new THREE.Mesh(
      wGeo,
      new THREE.MeshPhysicalMaterial({
        color: isThrow ? 0x0a2e3f : isSea ? 0x0e3547 : 0x08293a,
        roughness: isSea ? 0.16 : 0.14,
        metalness: 0,
        envMapIntensity: isSea ? 0.62 : 0.85,
        clearcoat: 0.45,
        clearcoatRoughness: 0.12,
      }),
    );
    water.position.z = isSea ? -100 : -200;
    scene.add(water);
    const wPos = wGeo.attributes.position as THREE.BufferAttribute;
    const wBase = Float32Array.from(wPos.array);

    // Sand
    const sGeo = new THREE.PlaneGeometry(700, 260, 90, 40);
    sGeo.rotateX(-Math.PI / 2);
    const sp = sGeo.attributes.position as THREE.BufferAttribute;
    for (let i = 0; i < sp.count; i++) {
      const z = sp.getZ(i);
      const x = sp.getX(i);
      const slope = Math.max(-1.2, (z + 130) * 0.055) - 1.0;
      const dune = Math.max(0, (z + 60) * 0.02);
      sp.setY(
        i,
        slope +
          dune +
          Math.sin(x * 0.21) * 0.12 +
          Math.sin(z * 0.34 + x * 0.1) * 0.09 +
          (Math.random() - 0.5) * 0.06,
      );
    }
    sGeo.computeVertexNormals();
    const sandMat = new THREE.MeshStandardMaterial({
      color: 0xc9ab7c,
      roughness: 0.96,
      metalness: 0,
    });
    const sand = new THREE.Mesh(sGeo, sandMat);
    sand.position.z = 132;
    sand.receiveShadow = true;
    beach.add(sand);
    const wetMat = new THREE.MeshStandardMaterial({
      color: 0x8a7350,
      roughness: 0.35,
      metalness: 0,
      transparent: true,
      opacity: 0.92,
    });
    const wet = new THREE.Mesh(new THREE.PlaneGeometry(700, 44), wetMat);
    wet.rotation.x = -Math.PI / 2;
    wet.position.set(0, 0.02, 24);
    beach.add(wet);

    // Foam
    const foamMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      depthWrite: false,
      opacity: 0.62,
    });
    const foam = new THREE.Mesh(new THREE.PlaneGeometry(700, 30), foamMat);
    foam.rotation.x = -Math.PI / 2;
    foam.position.set(0, 0.06, 18);
    beach.add(foam);
    const foam2Mat = foamMat.clone();
    foam2Mat.opacity = 0.5;
    const foam2 = new THREE.Mesh(foam.geometry, foam2Mat);
    foam2.rotation.x = -Math.PI / 2;
    foam2.scale.set(1, 1, 0.7);
    foam2.position.set(0, 0.05, 4);
    beach.add(foam2);

    // Rocks, shells, grass
    for (const [s, x, y, z] of [
      [1.5, -11, -0.2, 22],
      [0.9, -8.6, 0.05, 29],
      [2.1, 15, -0.4, 14],
    ]) {
      const r = rock(s!);
      r.position.set(x!, y!, z);
      beach.add(r);
    }
    const shellMat = new THREE.MeshStandardMaterial({ color: 0xf0e3ce, roughness: 0.5 });
    for (let s = 0; s < 7; s++) {
      const sh = new THREE.Mesh(
        new THREE.SphereGeometry(0.13, 12, 8, 0, Math.PI * 2, 0, 1.4),
        shellMat,
      );
      sh.position.set(
        (Math.random() - 0.5) * 16,
        0.16 + Math.random() * 0.06,
        27 + Math.random() * 11,
      );
      sh.rotation.set(Math.random(), Math.random() * 6, Math.random() * 0.4);
      sh.scale.set(1, 0.6, 1);
      sh.castShadow = true;
      beach.add(sh);
    }
    const grassMat = new THREE.MeshStandardMaterial({ color: 0x6f7a4e, roughness: 0.9 });
    for (let g = 0; g < 26; g++) {
      const bl = new THREE.Mesh(new THREE.ConeGeometry(0.07, 1.1 + Math.random(), 4), grassMat);
      bl.position.set(
        (Math.random() < 0.5 ? -1 : 1) * (10 + Math.random() * 16),
        1.5 + Math.random() * 0.5,
        44 + Math.random() * 30,
      );
      bl.rotation.z = (Math.random() - 0.5) * 0.5;
      bl.castShadow = true;
      beach.add(bl);
    }

    // Clouds & birds
    const clouds: THREE.Sprite[] = [];
    const cloudMat = new THREE.SpriteMaterial({
      transparent: true,
      opacity: 0.55,
      depthWrite: false,
    });
    for (let c = 0; c < 5; c++) {
      const cl = new THREE.Sprite(cloudMat);
      cl.scale.set(120 + Math.random() * 90, 34 + Math.random() * 18, 1);
      cl.position.set(
        (Math.random() - 0.5) * 300,
        34 + Math.random() * 26,
        -180 - Math.random() * 120,
      );
      clouds.push(cl);
      scene.add(cl);
    }
    const birds: THREE.Line[] = [];
    const birdMat = new THREE.LineBasicMaterial({
      color: 0x2b3238,
      transparent: true,
      opacity: 0.55,
    });
    for (let b = 0; b < 4; b++) {
      const bg = new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(-0.9, 0, 0),
        new THREE.Vector3(0, 0.45, 0),
        new THREE.Vector3(0.9, 0, 0),
      ]);
      const bd = new THREE.Line(bg, birdMat);
      bd.position.set(-60 + b * 22, 24 + Math.random() * 12, -110 - Math.random() * 60);
      bd.scale.setScalar(1 + Math.random() * 0.6);
      birds.push(bd);
      beach.add(bd);
    }

    // The storm sky is a back-facing dome that cross-fades over scene.background, so day and
    // weather skies blend rather than cut. Allocated once, driven only by opacity.
    const stormSkyMat = new THREE.MeshBasicMaterial({
      side: THREE.BackSide,
      transparent: true,
      opacity: 0,
      depthWrite: false,
      fog: false,
      color: 0x2b3a42,
    });
    const stormSky = new THREE.Mesh(new THREE.SphereGeometry(860, 32, 16), stormSkyMat);
    stormSky.renderOrder = -1;
    scene.add(stormSky);

    // Storm clouds, rain and spray are allocated once, at load, in both weather states and
    // driven purely by opacity — so switching weather adds and removes nothing (the rule in
    // IMPLEMENTATION.md) and the scene graph differs only in materials and these groups.
    const stormCloudMat = new THREE.SpriteMaterial({
      transparent: true,
      opacity: 0,
      depthWrite: false,
      color: WEATHER.storm.cloudTint,
    });
    const stormClouds: THREE.Sprite[] = [];
    for (let c = 0; c < STORM_CLOUDS; c++) {
      const cl = new THREE.Sprite(stormCloudMat);
      cl.scale.set(190 + Math.random() * 110, 62 + Math.random() * 26, 1);
      cl.position.set(
        (Math.random() - 0.5) * 420,
        22 + Math.random() * 40,
        -140 - Math.random() * 160,
      );
      stormClouds.push(cl);
      scene.add(cl);
    }

    // Rain: one LineSegments draw call, 1700 two-point streaks wrapping at 42 units. The spawn
    // volume deliberately excludes the band around the resting bottle, so no streak ever
    // crosses the glass.
    const rainGeo = new THREE.BufferGeometry();
    const rainArr = new Float32Array(tier.rainSegments * 6);
    const rainSeed = new Float32Array(tier.rainSegments * 4);
    for (let q = 0; q < tier.rainSegments; q++) {
      rainSeed[q * 4] = (Math.random() - 0.5) * 52;
      rainSeed[q * 4 + 1] = Math.random() * 40;
      rainSeed[q * 4 + 2] = 8 + Math.random() * 40;
      rainSeed[q * 4 + 3] = 20 + Math.random() * 18;
    }
    rainGeo.setAttribute('position', new THREE.BufferAttribute(rainArr, 3));
    const rainMat = new THREE.LineBasicMaterial({
      color: 0xe4f1f4,
      transparent: true,
      opacity: 0,
      depthWrite: false,
    });
    const rain = new THREE.LineSegments(rainGeo, rainMat);
    rain.frustumCulled = false;
    scene.add(rain);
    const rainPos = rainGeo.attributes.position as THREE.BufferAttribute;

    const sprayMat = new THREE.SpriteMaterial({ transparent: true, opacity: 0, depthWrite: false });
    const spray: Array<{ sprite: THREE.Sprite; ph: number; bx: number; k: number }> = [];
    for (let si = 0; si < SPRAY_SPRITES; si++) {
      const sp = new THREE.Sprite(sprayMat);
      sp.scale.set(22 + Math.random() * 16, 5 + Math.random() * 4, 1);
      sp.position.set(
        (Math.random() - 0.5) * 60,
        1.2 + Math.random() * 1.6,
        12 + Math.random() * 14,
      );
      spray.push({
        sprite: sp,
        ph: Math.random() * 6.283,
        bx: sp.position.x,
        k: 0.3 + Math.random() * 0.7,
      });
      scene.add(sp);
    }

    // Bottle + splash
    const bottle = makeBottle(null, tier.transmission);
    glassMats.push({ m: bottle.glass, full: 1 });
    bottle.group.scale.setScalar(isThrow ? 5 : isSea ? 2.4 : 4.2);
    scene.add(bottle.group);
    const ripples: THREE.Mesh[] = [];
    const drops: Array<{ mesh: THREE.Mesh; a: number; sp: number; up: number }> = [];
    if (isThrow) {
      for (let i = 0; i < 3; i++) {
        const rp = new THREE.Mesh(
          new THREE.RingGeometry(0.6, 0.85, 48),
          new THREE.MeshBasicMaterial({
            color: 0xffffff,
            transparent: true,
            opacity: 0,
            side: THREE.DoubleSide,
            depthWrite: false,
          }),
        );
        rp.rotation.x = -Math.PI / 2;
        ripples.push(rp);
        scene.add(rp);
      }
      const dMat = new THREE.MeshPhysicalMaterial({
        color: 0xdff1f3,
        roughness: 0.05,
        transmission: 0.9,
        thickness: 0.2,
        transparent: true,
      });
      setTransmission(dMat, tier.transmission, 0.9);
      glassMats.push({ m: dMat, full: 0.9 });
      for (let i = 0; i < 14; i++) {
        const mesh = new THREE.Mesh(
          new THREE.SphereGeometry(0.09 + Math.random() * 0.1, 8, 6),
          dMat,
        );
        mesh.visible = false;
        drops.push({
          mesh,
          a: Math.random() * Math.PI * 2,
          sp: 1.6 + Math.random() * 3.4,
          up: 3 + Math.random() * 4.5,
        });
        scene.add(mesh);
      }
    }

    let throwT = 0;
    // ---- open-sea rig (mode="sea") — SEA_SCENE.md. Allocated once; weather drives opacity. ----
    const caps: Array<{ sprite: THREE.Sprite; ph: number; bx: number; calm: boolean }> = [];
    const washMat = new THREE.SpriteMaterial({ transparent: true, depthWrite: false, opacity: 0 });
    const wash = new THREE.Sprite(washMat);
    const lightningMat = new THREE.SpriteMaterial({
      transparent: true,
      depthWrite: false,
      opacity: 0,
    });
    const lightning = new THREE.Sprite(lightningMat);
    const lightningLamp = new THREE.DirectionalLight(0xd8e6f0, 0);
    const key = new THREE.DirectionalLight(0xe6f3f6, 1.3);
    const rim = new THREE.PointLight(0xcfe6ea, 2.4, 9, 2);
    if (isSea) {
      // 14 whitecaps: the first 5 are the calm set, the other 9 fade in with the storm.
      for (let ci = 0; ci < 14; ci++) {
        const cap = new THREE.Sprite(
          new THREE.SpriteMaterial({ transparent: true, depthWrite: false, opacity: 0 }),
        );
        const calm = ci < 5;
        const cs = calm ? 2.4 + Math.random() * 3 : 4 + Math.random() * 5;
        cap.scale.set(cs, cs * 0.3, 1);
        cap.position.set((Math.random() - 0.5) * 90, 0.2, -14 - Math.random() * 90);
        caps.push({ sprite: cap, ph: Math.random() * 6.283, bx: cap.position.x, calm });
        scene.add(cap);
      }
      // Subject key and rim: fully transmissive glass over dark water has nothing to refract
      // and renders as the water behind it without these (SEA_SCENE.md · Lighting).
      key.position.set(3.4, 3.2, 9.5);
      key.target.position.set(0.35, 0, 4.6);
      scene.add(key);
      scene.add(key.target);
      rim.position.set(-1.6, 1.1, 6.2);
      scene.add(rim);
      // Contact wash under the bottle, so it never reads as hovering over a gradient.
      wash.scale.set(1.15, 0.5, 1);
      scene.add(wash);
      // Distant lightning: one soft horizon glow and one lamp, on a 9s sin² envelope — no
      // flash, no strobe, never above 0.2 Hz, and disabled under reduced motion.
      lightning.scale.set(150, 40, 1);
      lightning.position.set(-40, 9, -150);
      scene.add(lightning);
      lightningLamp.position.set(-40, 20, -150);
      scene.add(lightningLamp);
    }
    let swellY = 0;

    const timer = new THREE.Timer();
    const t0 = isThrow ? 0 : isSea ? (opts.weather() === 'storm' ? 6.2 : 2) : 3;

    // Wave amplitude and speed ramp with the weather blend; the mesh itself never changes.
    // Open water rolls harder than the shore break even when calm (1.7 vs 1.0) and only a
    // little more in a storm (1.9): the camera rides the same swell, so the sea reads as
    // heavy rather than tall.
    const waveAmp = (k: number) =>
      isSea
        ? 0.3 + 0.22 * k
        : WEATHER.calm.waveAmplitude +
          (WEATHER.storm.waveAmplitude - WEATHER.calm.waveAmplitude) * k;
    const waveSpeed = (k: number) =>
      isSea
        ? 1.15 + 0.35 * k
        : WEATHER.calm.waveSpeed + (WEATHER.storm.waveSpeed - WEATHER.calm.waveSpeed) * k;

    // The one surface function: the water mesh and the bottle at sea both sample it, so the
    // bottle sits *on* the wave it is drawn over rather than on an average height. It returns
    // the slope too, so the mesh normals come from the waves themselves instead of being
    // re-derived from the triangles every frame (measured: two thirds of the water's CPU time).
    const wave = { y: 0, dx: 0, dz: 0 };
    function sampleSurface(x: number, z: number, t: number, weatherK: number) {
      const amp = waveAmp(weatherK);
      const speed = waveSpeed(weatherK);
      if (isSea) {
        // Open-water swell: three crossing trains a few metres long plus a short ripple.
        const p1 = x * 0.32 + t * speed * 1.1;
        const p2 = z * 0.41 - t * speed * 0.85;
        const p3 = (x + z) * 0.19 + t * speed * 1.6;
        const p4 = x * 1.3 + z * 0.9 + t * speed * 2.2;
        const c3 = Math.cos(p3) * 0.18 * 0.19;
        const c4 = Math.cos(p4) * 0.08;
        wave.y =
          amp *
          (Math.sin(p1) * 0.34 + Math.sin(p2) * 0.28 + Math.sin(p3) * 0.18 + Math.sin(p4) * 0.08);
        wave.dx = amp * (Math.cos(p1) * 0.34 * 0.32 + c3 + c4 * 1.3);
        wave.dz = amp * (Math.cos(p2) * 0.28 * 0.41 + c3 + c4 * 0.9);
        return wave;
      }
      const p1 = x * 0.07 + t * speed * 1.1;
      const p2 = z * 0.09 - t * speed * 0.85;
      const p3 = (x + z) * 0.045 + t * speed * 1.6;
      const c3 = Math.cos(p3) * 0.18 * 0.045;
      wave.y = amp * (Math.sin(p1) * 0.34 + Math.sin(p2) * 0.28 + Math.sin(p3) * 0.18);
      wave.dx = amp * (Math.cos(p1) * 0.34 * 0.07 + c3);
      wave.dz = amp * (Math.cos(p2) * 0.28 * 0.09 + c3);
      return wave;
    }
    function surfaceHeight(x: number, z: number, t: number, weatherK: number) {
      return sampleSurface(x, z, t, weatherK).y;
    }

    const wNormal = wGeo.attributes.normal as THREE.BufferAttribute;
    function updateWater(t: number, weatherK = 0) {
      const arr = wPos.array as Float32Array;
      const nrm = wNormal.array as Float32Array;
      for (let i = 0; i < wPos.count; i++) {
        const s = sampleSurface(wBase[i * 3]!, wBase[i * 3 + 2]!, t, weatherK);
        arr[i * 3 + 1] = s.y;
        // The normal of y = f(x, z) is (-df/dx, 1, -df/dz), normalised.
        const inv = 1 / Math.sqrt(s.dx * s.dx + 1 + s.dz * s.dz);
        nrm[i * 3] = -s.dx * inv;
        nrm[i * 3 + 1] = inv;
        nrm[i * 3 + 2] = -s.dz * inv;
      }
      wPos.needsUpdate = true;
      wNormal.needsUpdate = true;
    }

    function poseThrow(t: number) {
      // Beats: 0.5 insert → 1.1 cork → 1.4 wind-up → 1.75 throw → 2.45 splash → 3.0 float → 3.4 pull-back.
      const hand = new THREE.Vector3(-3.2, 3.6, 34);
      const insert = smooth((t - 0.5) / 0.6);
      const corkIn = smooth((t - 1.1) / 0.3);
      const wind = smooth((t - 1.4) / 0.35);
      const flight = clamp01((t - 1.75) / 0.7);
      const after = clamp01((t - 2.45) / 0.55);
      const pull = smooth((t - 3.4) / 0.9);

      bottle.paper.position.y = 0.095 + (1 - insert) * 0.36;
      bottle.paper.visible = t >= 0.5 || insert > 0;
      bottle.cork.position.y = 0.318 + (1 - corkIn) * 0.14;

      if (t < 1.75) {
        bottle.group.position.set(hand.x - wind * 1.1, hand.y - wind * 0.4, hand.z + wind * 1.4);
        bottle.group.rotation.set(-0.35 - wind * 0.25, 0.4, 0.5 - wind * 0.3);
        cam.position.set(-4.6, 4.2 - wind * 0.4, 41);
        cam.rotation.set(0, 0, 0);
        cam.lookAt(hand.x * 0.8, 1.4 + (1 - wind) * 1.2, hand.z * 0.55);
        cam.rotateZ(-wind * 0.1);
        ripples.forEach((r) => ((r.material as THREE.MeshBasicMaterial).opacity = 0));
        drops.forEach((d) => (d.mesh.visible = false));
        return;
      }
      const ex = -3.2 + flight * 9.5;
      const ey = 3.6 + Math.sin(flight * Math.PI) * 10 - flight * 3.4;
      const ez = 34 - flight * 40;
      if (flight < 1) {
        bottle.group.position.set(ex, Math.max(ey, 0.1), ez);
        bottle.group.rotation.set(flight * 5.2, flight * 2.1, 0.5 + flight * 3.4);
      } else {
        bottle.group.position.set(ex, 0.15 + Math.sin(t * 2.2) * 0.12, ez);
        bottle.group.rotation.set(-1.2, 0.4, 0.2 + Math.sin(t * 1.6) * 0.05);
      }
      ripples.forEach((r, i) => {
        const rp = Math.max(0, after - i * 0.16);
        r.position.set(ex, 0.05, ez);
        r.scale.setScalar(1 + rp * 11);
        (r.material as THREE.MeshBasicMaterial).opacity =
          after > 0 ? Math.max(0, 0.55 * (1 - rp)) : 0;
      });
      drops.forEach((d) => {
        const dt = after * 1.5;
        if (after <= 0 || dt > 1.1) {
          d.mesh.visible = false;
          return;
        }
        d.mesh.visible = true;
        d.mesh.position.set(
          ex + Math.cos(d.a) * d.sp * dt,
          0.1 + d.up * dt - 9.8 * dt * dt * 0.5,
          ez + Math.sin(d.a) * d.sp * dt,
        );
      });
      const camBase = new THREE.Vector3(-4.6 + flight * 1.4, 4.2 + flight * 1.6, 41 - flight * 3);
      cam.position.set(camBase.x, camBase.y + pull * 22, camBase.z + pull * 6);
      cam.fov = 46 - pull * 6;
      cam.updateProjectionMatrix();
      cam.lookAt(
        bottle.group.position.x * 0.8,
        Math.max(1.4, bottle.group.position.y * 0.7),
        bottle.group.position.z * 0.55,
      );
    }

    // ---- weather blend ----
    // `blend` is 0 at calm and 1 at storm and moves over WEATHER_BLEND_S. Only materials,
    // lights, fog and the weather groups read it.
    let blend = opts.weather() === 'storm' ? 1 : 0;
    const lerp = (a: number, b: number, k: number) => a + (b - a) * k;
    const tmpA = new THREE.Color();
    const tmpB = new THREE.Color();
    const mix = (a: number, b: number, k: number) =>
      tmpA.setHex(a).lerp(tmpB.setHex(b), k).getHex();

    function applyWeather(dt: number) {
      const target = opts.weather() === 'storm' ? 1 : 0;
      if (blend !== target) {
        const step = reduced ? 1 : dt / WEATHER_BLEND_S;
        blend = target > blend ? Math.min(target, blend + step) : Math.max(target, blend - step);
      }
      const k = smooth(blend);
      const calm = WEATHER.calm;
      const storm = WEATHER.storm;
      renderer.toneMappingExposure = lerp(calm.exposure, storm.exposure, k);
      sun.color.setHex(mix(calm.sun.color, storm.sun.color, k));
      sun.intensity = lerp(calm.sun.intensity, storm.sun.intensity, k);
      hemi.intensity = lerp(calm.hemi.intensity, storm.hemi.intensity, k);
      if (scene.fog instanceof THREE.Fog) {
        scene.fog.color.setHex(mix(calm.fog.color, storm.fog.color, k));
        // At night the open sea's haze must sit against a dark sky, or the horizon reads as a band.
        if (isSea && opts.phase() === 'night') scene.fog.color.lerp(NIGHT_HAZE, 0.62);
        // Open water has no beach to hide the plane's far edge, so its fog sits much closer.
        scene.fog.near = isSea ? lerp(40, 30, k) : lerp(calm.fog.near, storm.fog.near, k);
        scene.fog.far = isSea ? lerp(240, 190, k) : lerp(calm.fog.far, storm.fog.far, k);
      }
      const wm = water.material;
      if (!isThrow) wm.color.setHex(mix(isSea ? 0x0e3547 : calm.water.color, storm.water.color, k));
      wm.roughness = lerp(calm.water.roughness, storm.water.roughness, k);
      wm.clearcoat = lerp(calm.water.clearcoat, storm.water.clearcoat, k);
      wm.clearcoatRoughness = lerp(
        calm.water.clearcoatRoughness,
        storm.water.clearcoatRoughness,
        k,
      );
      sandMat.color.setHex(mix(calm.sandTint, storm.sandTint, k));
      wetMat.color.setHex(mix(calm.wetTint, storm.wetTint, k));
      wetMat.roughness = lerp(calm.wetRoughness, storm.wetRoughness, k);
      cloudMat.opacity = lerp(calm.cloudOpacity, storm.cloudOpacity, k);
      cloudMat.color.setHex(mix(calm.cloudTint, storm.cloudTint, k));
      stormCloudMat.opacity = lerp(calm.stormCloudOpacity, storm.stormCloudOpacity, k);
      stormSkyMat.opacity = k;
      birdMat.opacity = lerp(calm.birdOpacity, storm.birdOpacity, k);
      const rainTarget = reduced ? REDUCED_RAIN_OPACITY : storm.rainOpacity;
      rainMat.opacity = lerp(calm.rainOpacity, rainTarget, k);
      sprayMat.opacity = lerp(calm.sprayOpacity, storm.sprayOpacity, k) * 0.7;
      if (isSea) {
        key.intensity = lerp(1.3, 2.6, k);
        rim.intensity = lerp(2.4, 5, k);
        // Night: the same dusk sky, dimmed sun and exposure — no second sky is needed to read
        // as after dark, and the key/rim keep the glass legible.
        const night = opts.phase() === 'night' ? 1 : 0;
        sun.intensity *= lerp(1, 0.3, night);
        hemi.intensity *= lerp(1, 0.55, night);
        renderer.toneMappingExposure *= lerp(1, 0.72, night);
        scene.backgroundIntensity = lerp(1, 0.32, night);
        for (const c of caps) c.sprite.material.opacity = c.calm ? lerp(0.12, 0.3, k) : 0.3 * k;
      }
      return k;
    }

    // Rain streaks fall and wrap; under reduced motion the field is drawn once and held.
    function updateRain(t: number) {
      if (rainMat.opacity <= 0.001) return;
      for (let q = 0; q < tier.rainSegments; q++) {
        const x = rainSeed[q * 4]!;
        const z = rainSeed[q * 4 + 2]!;
        const speed = rainSeed[q * 4 + 3]!;
        const y = reduced
          ? rainSeed[q * 4 + 1]!
          : (rainSeed[q * 4 + 1]! + 42 - ((t * speed) % 42)) % 42;
        const i = q * 6;
        rainArr[i] = x;
        rainArr[i + 1] = y;
        rainArr[i + 2] = z;
        rainArr[i + 3] = x + 0.11 * 1.4;
        rainArr[i + 4] = y - 1.4;
        rainArr[i + 5] = z;
      }
      rainPos.needsUpdate = true;
    }

    function frame() {
      timer.update();
      const dt = timer.getDelta();
      const t = t0 + (reduced && !isThrow ? 0 : timer.getElapsed());
      const wk = applyWeather(dt);
      const foamHz = lerp(WEATHER.calm.foamSurgeHz, WEATHER.storm.foamSurgeHz, wk);
      const foamTravel = lerp(WEATHER.calm.foamTravel, WEATHER.storm.foamTravel, wk);
      const foamPeak = lerp(WEATHER.calm.foamOpacity, WEATHER.storm.foamOpacity, wk);
      const cloudDrift = lerp(WEATHER.calm.cloudDrift, WEATHER.storm.cloudDrift, wk);
      updateWater(isThrow ? throwT + 1.1 : t, wk);
      updateRain(t);
      spray.forEach((sp) => {
        sp.sprite.position.x = sp.bx + (reduced ? 0 : Math.sin(t * 0.5 + sp.ph) * 5);
      });
      if (foamMat.map) foamMat.map.offset.x = t * 0.012;
      if (foam2Mat.map) foam2Mat.map.offset.x = -t * 0.008;
      foam.position.z = 18 + Math.sin(t * foamHz) * foamTravel;
      foamMat.opacity = foamPeak + Math.sin(t * foamHz) * 0.16;
      wetMat.opacity = 0.86 + Math.sin(t * 0.35) * 0.1;
      clouds.forEach((c, i) => (c.position.x += reduced ? 0 : cloudDrift * (i % 2 ? 1 : -1)));
      stormClouds.forEach(
        (c, i) => (c.position.x += reduced ? 0 : cloudDrift * (i % 2 ? 1 : -1) * 0.8),
      );
      birds.forEach((b, i) => {
        b.position.x = -60 + i * 22 + Math.sin(t * 0.12 + i) * 34;
        b.position.y = 24 + i * 3 + Math.sin(t * 0.8 + i * 2) * 1.2;
      });
      if (isThrow) {
        poseThrow(throwT);
      } else if (isSea) {
        // The bottle rides the real surface and the camera rides the same swell, as a nearby
        // boat would, so the bottle holds its place in frame at any sea state.
        const bx = 0.35;
        const bz = 4.6;
        // The surface function takes the water mesh's local coordinates.
        const wy = surfaceHeight(bx - water.position.x, bz - water.position.z, t, wk);
        const by = wy - 0.035;
        swellY += (wy - swellY) * (reduced ? 1 : 0.12);
        bottle.group.visible = true;
        bottle.group.position.set(bx, by, bz);
        bottle.group.rotation.set(
          -1.44 + Math.sin(t * lerp(0.7, 1.5, wk)) * lerp(0.06, 0.13, wk),
          0.7 + Math.sin(t * 0.23) * 0.06,
          0.16 + Math.sin(t * lerp(0.52, 0.95, wk)) * lerp(0.07, 0.13, wk),
        );
        cam.position.set(Math.sin(t * 0.09) * 0.4, 1.22 + swellY + Math.sin(t * 0.19) * 0.07, 11.2);
        cam.lookAt(0.35, 0.42 + swellY, 4.6);
        for (const c of caps) {
          c.sprite.position.x = c.bx + Math.sin(t * 0.25 + c.ph) * 3;
          c.sprite.position.y =
            0.18 + Math.sin(t * lerp(0.6, 1.1, wk) + c.ph) * lerp(0.18, 0.5, wk);
          c.sprite.material.opacity +=
            Math.sin(t * 0.9 + c.ph) * lerp(0.05, 0.12, wk) * (c.calm ? 1 : wk);
        }
        wash.position.set(bx, by + 0.06, bz + 0.02);
        washMat.opacity = lerp(0.34, 0.5, wk) + Math.sin(t * 1.3) * 0.1;
        wash.scale.set(1.6 + Math.sin(t * 0.9) * 0.14, 0.7, 1);
        const cyc = t % 9;
        const envelope = cyc < 1.4 ? Math.pow(Math.sin((cyc / 1.4) * Math.PI), 2) : 0;
        const amt = reduced ? 0 : envelope * wk;
        lightningMat.opacity = amt * 0.3;
        lightningLamp.intensity = amt * 0.5;
      } else {
        // Framing per reference C2: the bottle rests a little left of centre in the lower half of
        // the frame, whole and unclipped, with the horizon in the upper third.
        bottle.group.visible = opts.showBottle();
        bottle.group.position.set(0.55, 0.14, 28.0);
        bottle.group.rotation.set(-1.3, 0.55 + Math.sin(t * 0.25) * 0.03, 0.24);
        cam.position.set(0.5 + Math.sin(t * 0.08) * 0.6, 2.7 + Math.sin(t * 0.21) * 0.09, 36.5);
        cam.lookAt(0.9, 0.7, 26);
      }
      renderer.render(scene, cam);
    }
    frameFn = frame;
    built.scene = scene;

    const controller: ThrowController = {
      seek(t) {
        throwT = t;
        // Without a running loop the parent drives the release frame by frame.
        if (!animated || !active()) renderOnce();
      },
    };
    // A weather or phase change, a late texture, a resize: a running loop picks it up; without
    // one, a single frame is drawn.
    repaint = () => {
      if (life.ready && !(animated && active())) renderOnce();
    };

    // One step down the tiers: a lower pixel ratio, then the shadow and glass-transmission
    // passes. Geometry stays as built, so the scene does not visibly jump.
    stepDown = () => {
      const next = QUALITIES[QUALITIES.indexOf(quality) + 1];
      if (!next) return;
      quality = next;
      const t = tierFor(next, wide, window.devicePixelRatio);
      renderer.setPixelRatio(t.pixelRatio);
      renderer.setSize(host.clientWidth || w, host.clientHeight || h, false);
      let recompile = false;
      if (!t.shadows && renderer.shadowMap.enabled) {
        renderer.shadowMap.enabled = false;
        sun.castShadow = false;
        recompile = true;
      }
      if (!t.transmission) for (const g of glassMats) setTransmission(g.m, false, g.full);
      if (recompile) forEachMaterial(scene, (m) => (m.needsUpdate = true));
      opts.onQuality(next);
    };

    // Resolves when the texture is in place, has failed, or the wait is over; never rejects. A
    // texture that arrives after the wait is still put in place and drawn; one that arrives
    // after the scene has gone is released at once.
    const loader = new THREE.TextureLoader();
    const waitMs = opts.textureWaitMs ?? TEXTURE_WAIT_MS;
    const loadInto = (url: string, apply: (tex: THREE.Texture) => void) =>
      new Promise<void>((resolve) => {
        let settled = false;
        const settle = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(settle, waitMs);
        cleanups.push(settle);
        loader.load(
          url,
          (tex) => {
            if (life.disposed) {
              tex.dispose();
              settle();
              return;
            }
            textures.add(tex);
            try {
              apply(tex);
            } catch (err) {
              fail(err);
              settle();
              return;
            }
            if (settled) repaint();
            settle();
          },
          undefined,
          settle,
        );
      });

    const applySky = (sky: THREE.Texture) => {
      sky.mapping = THREE.EquirectangularReflectionMapping;
      sky.colorSpace = THREE.SRGBColorSpace;
      scene.background = sky;
      if (life.lost) return;
      // Reflections are a refinement: without them the scene still draws.
      const pmrem = new THREE.PMREMGenerator(renderer);
      try {
        built.envTarget?.dispose();
        built.envTarget = pmrem.fromEquirectangular(sky);
        scene.environment = built.envTarget.texture;
      } catch {
        built.envTarget = null;
        scene.environment = null;
      } finally {
        pmrem.dispose();
      }
    };
    const essential = [
      loadInto(isThrow ? TEX.skyThrow : TEX.skyShore, applySky),
      loadInto(TEX.sand, (tex) => {
        tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
        tex.colorSpace = THREE.SRGBColorSpace;
        tex.repeat.set(26, 10);
        sandMat.map = tex;
        sandMat.needsUpdate = true;
      }),
      loadInto(TEX.sandWet, (tex) => {
        tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
        tex.colorSpace = THREE.SRGBColorSpace;
        tex.repeat.set(20, 3);
        wetMat.map = tex;
        wetMat.needsUpdate = true;
      }),
      loadInto(TEX.foam, (tex) => {
        tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
        tex.repeat.set(12, 1);
        foamMat.map = tex;
        foamMat.needsUpdate = true;
        const second = tex.clone();
        textures.add(second);
        second.needsUpdate = true;
        foam2Mat.map = second;
        foam2Mat.needsUpdate = true;
      }),
      loadInto(TEX.cloud, (tex) => {
        cloudMat.map = tex;
        cloudMat.needsUpdate = true;
        for (const m of [washMat, lightningMat, ...caps.map((c) => c.sprite.material)]) {
          m.map = tex;
          m.needsUpdate = true;
        }
      }),
    ];
    // Storm textures load beside the calm ones and never hold back the first frame; until they
    // arrive, the tinted sprites carry the storm.
    void loadInto(TEX.skyStorm, (tex) => {
      tex.mapping = THREE.EquirectangularReflectionMapping;
      tex.colorSpace = THREE.SRGBColorSpace;
      stormSkyMat.map = tex;
      stormSkyMat.color.setHex(0xffffff);
      stormSkyMat.needsUpdate = true;
    });
    void loadInto(TEX.cloudStorm, (tex) => {
      stormCloudMat.map = tex;
      stormCloudMat.needsUpdate = true;
    });
    void loadInto(TEX.spray, (tex) => {
      sprayMat.map = tex;
      sprayMat.needsUpdate = true;
    });

    // Ready means a frame is on screen: only a frame actually drawn counts.
    void Promise.all(essential)
      .then(() => {
        if (life.disposed || life.lost || life.ready) return;
        if (!renderOnce()) return;
        life.ready = true;
        cleanups.push(() => opts.onController(null));
        opts.onStatus('ready');
        opts.onController(isThrow ? controller : null);
        schedule();
      })
      .catch(fail);

    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(() => {
        const W = host.clientWidth;
        const H = host.clientHeight;
        if (!W || !H || life.disposed || life.lost) return;
        renderer.setSize(W, H, false);
        cam.aspect = W / H;
        if (!isThrow && !isSea) cam.fov = W >= 900 ? 34 : 40;
        cam.updateProjectionMatrix();
        repaint();
      });
      ro.observe(host);
      cleanups.push(() => ro.disconnect());
    }
    if (typeof IntersectionObserver !== 'undefined') {
      const io = new IntersectionObserver(
        (entries) => {
          life.inView = entries[0]?.isIntersecting ?? true;
          if (life.inView) resume();
          else stopLoop();
        },
        { threshold: 0.02 },
      );
      io.observe(host);
      cleanups.push(() => io.disconnect());
    }
    const onVisibility = () => {
      life.pageVisible = !document.hidden;
      if (life.pageVisible) resume();
      else stopLoop();
    };
    document.addEventListener('visibilitychange', onVisibility);
    cleanups.push(() => document.removeEventListener('visibilitychange', onVisibility));
  } catch (err) {
    fail(err);
  }
  return handle;
}

function sceneNotice(mode: SceneMode, status: SceneStatus, noWebGL: boolean): string {
  const what =
    mode === 'sea'
      ? 'The live view of the sea'
      : mode === 'shore'
        ? 'The 3D shore'
        : 'The release animation';
  const journey = mode === 'sea' ? ' The bottle’s journey is not affected.' : '';
  if (status === 'lost')
    return `${what} stopped because the device’s graphics were reset.${journey}`;
  if (noWebGL) return `${what} needs WebGL, which this device cannot provide.${journey}`;
  return `${what} could not be drawn on this device.${journey}`;
}

// Real-time coastal scene ported from the handoff's shore3d.js: displaced water, textured sand
// with a wet band, scrolling foam, rocks, shells, dune grass, drifting clouds, gulls and a
// physically-based glass bottle. The parent owns the throw timeline via seek().
export function ShoreScene({
  mode,
  showBottle = true,
  weather = 'calm',
  phase = 'night',
  onReady,
  onController,
  onStatus,
  showFallback = true,
}: Props) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<SceneStatus>('loading');
  const [noWebGL, setNoWebGL] = useState(false);
  // Bumped to rebuild the scene from scratch: a context the GPU restored, or "Try again".
  const [attempt, setAttempt] = useState(0);
  const restores = useRef(0);
  const handleRef = useRef<SceneHandle | null>(null);
  // The scene reads these through refs, so a change never re-creates the canvas.
  const view = useRef({ weather, phase, showBottle });
  const callbacks = useRef({ onReady, onController, onStatus });
  useEffect(() => {
    callbacks.current = { onReady, onController, onStatus };
  }, [onReady, onController, onStatus]);
  useEffect(() => {
    view.current = { weather, phase, showBottle };
    handleRef.current?.repaint();
  }, [weather, phase, showBottle]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let current = true;
    // Reported after the effect has run, and never once this run has ended.
    const report = (s: SceneStatus) =>
      queueMicrotask(() => {
        if (!current) return;
        setStatus(s);
        callbacks.current.onStatus?.(s);
        if (s === 'ready') callbacks.current.onReady?.();
      });
    const support = webglSupport();
    if (!support.available) {
      // No WebGL at all: say so without asking three.js to try, which logs errors to the
      // console on every visit (audit FE-R-014).
      queueMicrotask(() => {
        if (current) setNoWebGL(true);
      });
      report('failed');
      return () => {
        current = false;
      };
    }
    report('loading');
    const quality = initialQuality(support.constrained);
    host.dataset.sceneQuality = quality;
    const handle = createScene(host, {
      mode,
      quality,
      reduced: prefersReducedMotion(),
      weather: () => view.current.weather,
      phase: () => view.current.phase,
      showBottle: () => view.current.showBottle,
      onStatus: report,
      onController: (c) => callbacks.current.onController?.(c),
      onQuality: (q) => {
        host.dataset.sceneQuality = q;
      },
      onRestored: () => {
        // The GPU handed the context back: rebuild, a bounded number of times per visit.
        if (current && restores.current < MAX_AUTO_RESTORES) {
          restores.current++;
          setAttempt((a) => a + 1);
        }
      },
    });
    handleRef.current = handle;
    return () => {
      current = false;
      handleRef.current = null;
      handle.dispose();
      callbacks.current.onController?.(null);
    };
  }, [mode, attempt]);

  const retry = () => {
    restores.current = 0;
    setAttempt((a) => a + 1);
  };
  const unavailable = status === 'failed' || status === 'lost';
  const notice = unavailable && showFallback;

  return (
    // Decorative while it draws; when it cannot, the notice must reach a screen reader too, so
    // the host stops hiding its contents (audit A11Y-008).
    <div
      ref={hostRef}
      className={`shore-scene ${mode}${status === 'ready' ? ' ready' : ''}`}
      data-scene-state={status}
      aria-hidden={notice ? undefined : true}
    >
      <div
        className="poster"
        aria-hidden
        style={{ backgroundImage: `url(${mode === 'throw' ? TEX.skyThrow : TEX.skyShore})` }}
      />
      {notice ? (
        <div className="scene-fallback" role="status">
          <p>{sceneNotice(mode, status, noWebGL)}</p>
          {noWebGL ? null : (
            <button type="button" className="btn-secondary scene-retry" onClick={retry}>
              Try again
            </button>
          )}
        </div>
      ) : null}
    </div>
  );
}
