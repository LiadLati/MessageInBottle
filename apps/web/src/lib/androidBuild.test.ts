import { describe, expect, it } from 'vitest';
import { pnpmCommand, releaseOriginProblem } from '../../scripts/android-build.mjs';

// A release build of the Android app may only ever talk to a real HTTPS server.
describe('the API origin a Play release is built with', () => {
  it('accepts a public https origin', () => {
    expect(releaseOriginProblem('https://api.seayou.app')).toBeNull();
    expect(releaseOriginProblem('https://seayou.app/')).toBeNull();
  });

  it.each([
    [undefined, /not set/],
    ['', /not set/],
    ['http://api.seayou.app', /must be https/],
    ['https://api.seayou.app/api', /origin only/],
    ['https://user:pw@api.seayou.app', /origin only/],
    ['https://10.0.2.2:3001', /development or placeholder/],
    ['https://localhost', /development or placeholder/],
    ['https://192.168.1.20', /development or placeholder/],
    ['https://seayou.example', /development or placeholder/],
    ['https://api.example.com', /development or placeholder/],
    ['not a url', /not a URL/],
  ])('refuses %j', (origin, why) => {
    expect(releaseOriginProblem(origin)).toMatch(why);
  });
});

// The build script starts pnpm three times. On Windows `pnpm` is a .cmd shim, which Node's
// execFile cannot start without a shell; pnpm's own JavaScript entry point always can.
describe('how the Android build script starts pnpm', () => {
  const node = '/usr/bin/node';

  it("runs pnpm's JavaScript entry point with the same Node when started through pnpm", () => {
    const win = 'C:\\Users\\me\\AppData\\Local\\pnpm\\.tools\\pnpm\\10.33.0\\bin\\pnpm.cjs';
    expect(pnpmCommand({ npm_execpath: win }, 'win32', 'C:\\node\\node.exe')).toEqual({
      file: 'C:\\node\\node.exe',
      prefix: [win],
      shell: false,
    });
    const unix = '/home/me/.cache/node/corepack/pnpm/10.33.0/bin/pnpm.cjs';
    expect(pnpmCommand({ npm_execpath: unix }, 'linux', node)).toEqual({
      file: node,
      prefix: [unix],
      shell: false,
    });
    expect(pnpmCommand({ npm_execpath: '/opt/pnpm/dist/pnpm.mjs' }, 'darwin', node).file).toBe(
      node,
    );
  });

  it('starts a native pnpm executable directly', () => {
    expect(pnpmCommand({ npm_execpath: 'C:\\tools\\pnpm.exe' }, 'win32', node)).toEqual({
      file: 'C:\\tools\\pnpm.exe',
      prefix: [],
      shell: false,
    });
  });

  it('falls back to the pnpm on PATH when not started through pnpm (or through npm)', () => {
    expect(pnpmCommand({}, 'linux', node)).toEqual({ file: 'pnpm', prefix: [], shell: false });
    expect(pnpmCommand({}, 'win32', node)).toEqual({ file: 'pnpm.cmd', prefix: [], shell: true });
    // npm sets npm_execpath to npm's own entry point, which is not pnpm.
    expect(
      pnpmCommand({ npm_execpath: '/usr/lib/node_modules/npm/bin/npm-cli.js' }, 'linux', node).file,
    ).toBe('pnpm');
  });
});
