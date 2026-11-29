// Outside the map chunk so a screen can decide to list its bottles without loading MapLibre.

export interface WebGLSupport {
  available: boolean;
  // The GPU as WebGL reports it ('' when unavailable or hidden).
  renderer: string;
  // A software rasteriser or an emulator's translated GPU: real-time 3D still works there, but a
  // frame costs many times more, and emulator GPU translators are the least tested drivers.
  constrained: boolean;
}

const CONSTRAINED_RENDERER =
  /swiftshader|llvmpipe|softpipe|software|android emulator|emulator opengl|gfxstream|goldfish/i;

let cached: WebGLSupport | null = null;

export function webglSupport(): WebGLSupport {
  if (cached) return cached;
  let result: WebGLSupport = { available: false, renderer: '', constrained: false };
  try {
    const c = document.createElement('canvas');
    const gl = c.getContext('webgl2') ?? c.getContext('webgl');
    if (gl) {
      let renderer = '';
      try {
        const info = gl.getExtension('WEBGL_debug_renderer_info');
        renderer = String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER) ?? '');
      } catch {
        renderer = '';
      }
      result = { available: true, renderer, constrained: CONSTRAINED_RENDERER.test(renderer) };
      // The probe must not keep a context alive: WebViews allow only a few at once, and the map
      // and a scene may both need one.
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    }
  } catch {
    result = { available: false, renderer: '', constrained: false };
  }
  cached = result;
  return result;
}

export function isWebGLAvailable(): boolean {
  return webglSupport().available;
}

// Tests only.
export function resetWebGLSupportCache(): void {
  cached = null;
}
