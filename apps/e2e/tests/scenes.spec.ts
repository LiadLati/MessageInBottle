import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';

// The three 3D scenes (the release, the bottle at sea, My Shore) drawn for real by three.js in
// the production bundle: in CI that is Chromium's software GPU, a stand-in for a weak device.
// These are the regressions behind the Android report of an empty sea view: a scene that never
// becomes visible, a lost context left on screen, stalled textures, and a release that could
// only be watched, never finished, without its animation.
//
// One sender and one recipient per project, made through the API (the sign-up screen is the
// smoke test's job); the browser starts already signed in as the sender.

const PASSWORD = 'A-long-test-password-1';
const SESSION_KEY = 'mib.session.token';

interface Account {
  token: string;
  username: string;
}

async function policyAcceptance(request: APIRequestContext) {
  const res = await request.get('/api/policies');
  const docs = ((await res.json()) as { documents: Array<{ id: string; version: string }> })
    .documents;
  const v = (id: string) => docs.find((d) => d.id === id)?.version ?? '1.1';
  return {
    acceptTerms: true,
    acceptGuidelines: true,
    acknowledgePrivacy: true,
    versions: { terms: v('terms'), guidelines: v('guidelines'), privacy: v('privacy') },
  };
}

async function account(
  request: APIRequestContext,
  name: string,
  shoreId: string,
): Promise<Account> {
  const username = name.slice(0, 30);
  const res = await request.post('/api/auth/register', {
    data: {
      username,
      email: `${username}@example.test`,
      password: PASSWORD,
      policies: await policyAcceptance(request),
    },
  });
  expect(res.status(), await res.text()).toBe(201);
  const { token } = (await res.json()) as { token: string };
  const shore = await request.put('/api/chart/my-shore', {
    data: { shoreId },
    headers: { authorization: `Bearer ${token}` },
  });
  expect(shore.status(), await shore.text()).toBe(204);
  return { token, username };
}

async function befriend(request: APIRequestContext, a: Account, b: Account) {
  const auth = (x: Account) => ({ authorization: `Bearer ${x.token}` });
  const sent = await request.post('/api/friends/requests', {
    data: { username: b.username },
    headers: auth(a),
  });
  expect(sent.ok(), await sent.text()).toBe(true);
  const list = (await (await request.get('/api/friends', { headers: auth(b) })).json()) as {
    incomingRequests: Array<{ id: string }>;
  };
  const accepted = await request.post(
    `/api/friends/requests/${list.incomingRequests[0].id}/accept`,
    {
      headers: auth(b),
    },
  );
  expect(accepted.ok(), await accepted.text()).toBe(true);
}

async function sentCount(request: APIRequestContext, a: Account) {
  const res = await request.get('/api/bottles/sent', {
    headers: { authorization: `Bearer ${a.token}` },
  });
  return ((await res.json()) as { bottles: unknown[] }).bottles.length;
}

// Console errors, uncaught exceptions and failed requests other than those a test causes.
function watch(page: Page) {
  const problems: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error') problems.push(`console: ${m.text()}`);
  });
  page.on('pageerror', (e) => problems.push(`exception: ${e.message}`));
  return problems;
}

async function signIn(page: Page, who: Account) {
  await page.addInitScript(
    ([key, token]) => sessionStorage.setItem(key, token),
    [SESSION_KEY, who.token],
  );
  await page.goto('/');
  await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
}

const nav = (page: Page, name: string) =>
  page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name, exact: true });

// Frames the scene has actually drawn, as it records them after each successful render.
const framesOf = async (scene: Locator) =>
  Number((await scene.getAttribute('data-scene-frames')) ?? '0');

async function expectDrawing(scene: Locator) {
  await expect(scene).toHaveAttribute('data-scene-state', 'ready', { timeout: 20_000 });
  const canvas = scene.locator('canvas');
  await expect(canvas).toHaveCSS('opacity', '1');
  const box = await canvas.boundingBox();
  expect(box?.width).toBeGreaterThan(100);
  expect(box?.height).toBeGreaterThan(100);
  const before = await framesOf(scene);
  await expect.poll(() => framesOf(scene), { timeout: 10_000 }).toBeGreaterThan(before + 2);
}

async function sendLetter(page: Page, to: Account) {
  await nav(page, 'Write').click();
  await page.getByRole('button', { name: new RegExp(`@${to.username}`) }).click();
  await page.getByLabel('Your letter').fill('A letter from the scene tests.');
  await page.getByRole('button', { name: 'Seal the letter' }).click();
  await page.getByRole('checkbox').first().check();
  await page.getByRole('button', { name: 'Seal and throw' }).click();
}

async function openSeaView(page: Page) {
  await nav(page, 'Ocean').click();
  const view = page.locator('button', { hasText: 'View at sea' }).last();
  const shown = () =>
    view
      .waitFor({ state: 'visible', timeout: 3000 })
      .then(() => true)
      .catch(() => false);
  // The bottle's card opens from its marker on the chart, or from the list of bottles.
  if (!(await shown())) {
    await page
      .getByRole('button', { name: /^Bottle to .+, at sea$/ })
      .first()
      .click();
  }
  if (!(await shown())) {
    await page.getByRole('button', { name: 'List the bottles' }).click();
    await page.locator('.row-item', { hasText: 'To ' }).first().click();
  }
  await view.click();
  return page.locator('.sea-viewer .shore-scene');
}

function overlaps(a: { x: number; y: number; width: number; height: number }, b: typeof a) {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

test.describe.serial('3D scenes', () => {
  let sender: Account;
  let recipient: Account;

  test.beforeAll(async ({ request }, info) => {
    const tag = `${info.project.name.slice(0, 2)}${Date.now().toString(36)}`;
    sender = await account(request, `scn_s_${tag}`, 'shore_pt_lisbon');
    recipient = await account(request, `scn_r_${tag}`, 'shore_us_new_york');
    await befriend(request, sender, recipient);
  });

  test('the release, the sea and the shore draw and keep drawing; repeated visits leak nothing', async ({
    page,
    request,
  }) => {
    const problems = watch(page);
    await signIn(page, sender);
    const before = await sentCount(request, sender);
    // The server's answer is held until the release scene has been seen drawing: the sequence
    // waits on its last beat for the sea, and keeps drawing meanwhile. Without this, a slow
    // runner can finish the 4.3 s release before the frames are counted.
    let answer!: () => void;
    const held = new Promise<void>((resolve) => (answer = resolve));
    await page.route(/\/api\/bottles\/release$/, async (route) => {
      await held;
      await route.continue();
    });
    await sendLetter(page, recipient);
    const thrown = page.locator('.shore-scene.throw');
    await expectDrawing(thrown);
    answer();
    // The map follows the committed release.
    await expect(thrown).toHaveCount(0, { timeout: 30_000 });
    expect(await sentCount(request, sender)).toBe(before + 1);

    for (let visit = 0; visit < 3; visit++) {
      const sea = await openSeaView(page);
      await expectDrawing(sea);
      await page.getByRole('button', { name: 'Back to map' }).click();
      await expect(page.locator('.sea-viewer')).toHaveCount(0);
    }
    // Every closed sea view released its canvas: only the map's remains.
    await expect(page.locator('.shore-scene canvas')).toHaveCount(0);

    await nav(page, 'My Shore').click();
    await expectDrawing(page.locator('.shore-scene.shore'));
    expect(problems).toEqual([]);
  });

  test('a lost graphics context shows a readable notice clear of the card, then recovers', async ({
    page,
  }, info) => {
    await signIn(page, sender);
    const sea = await openSeaView(page);
    await expectDrawing(sea);
    await page.evaluate(() => {
      const gl = document
        .querySelector<HTMLCanvasElement>('.sea-viewer .shore-scene canvas')!
        .getContext('webgl2')!;
      const ext = gl.getExtension('WEBGL_lose_context')!;
      (window as unknown as { __lose: WEBGL_lose_context }).__lose = ext;
      ext.loseContext();
    });
    await expect(sea).toHaveAttribute('data-scene-state', 'lost');
    const notice = sea.locator('.scene-fallback');
    await expect(notice).toBeVisible();
    await expect(notice).toContainText('graphics were reset');
    await expect(notice).toHaveCSS('font-size', '15px');
    const box = (await notice.boundingBox())!;
    for (const other of ['.sea-card', '.sea-back']) {
      expect(overlaps(box, (await page.locator(other).boundingBox())!), other).toBe(false);
    }
    await page.screenshot({ path: info.outputPath('sea-notice.png') });
    // Nothing is drawn while the context is gone.
    const frozen = await framesOf(sea);
    await page.waitForTimeout(800);
    expect(await framesOf(sea)).toBe(frozen);

    await page.evaluate(() =>
      (window as unknown as { __lose: WEBGL_lose_context }).__lose.restoreContext(),
    );
    await expectDrawing(sea);
    await expect(notice).toHaveCount(0);
  });

  test('stalled textures still give a drawn scene', async ({ page }) => {
    await signIn(page, sender);
    await page.route(/\/textures\//, () => {
      // Never answered.
    });
    const sea = await openSeaView(page);
    await expectDrawing(sea);
  });

  test('a scene that cannot draw: a readable notice, and the release still completes once', async ({
    page,
    request,
  }, info) => {
    // Every scene canvas gets no WebGL context; the map keeps its own.
    await page.addInitScript(() => {
      // Re-applied with the canvas as `this` below.
      // eslint-disable-next-line @typescript-eslint/unbound-method
      const original = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (
        this: HTMLCanvasElement,
        ...args: Parameters<typeof original>
      ) {
        if (this.closest('.shore-scene')) return null;
        return original.apply(this, args);
      } as typeof original;
    });
    await signIn(page, sender);
    const before = await sentCount(request, sender);
    await sendLetter(page, recipient);
    await expect(
      page.getByText('The release animation is not available on this device.', { exact: false }),
    ).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText('The sea has it. Your bottle is on its way.')).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.locator('.release-fallback')).toHaveCount(0, { timeout: 10_000 });
    expect(await sentCount(request, sender)).toBe(before + 1);

    await nav(page, 'My Shore').click();
    const notice = page.locator('.shore-scene.shore .scene-fallback');
    await expect(notice).toContainText('could not be drawn');
    await page.screenshot({ path: info.outputPath('shore-notice.png') });
    const box = (await notice.boundingBox())!;
    for (const other of ['.world-header', '.sheet']) {
      const o = page.locator(other).first();
      if (await o.isVisible()) expect(overlaps(box, (await o.boundingBox())!), other).toBe(false);
    }
  });

  test('a release whose animation cannot even load still completes once', async ({
    page,
    request,
  }) => {
    await page.route(/\/assets\/ReleaseSequence-[^/]+\.js$/, (r) => r.abort());
    await signIn(page, sender);
    const before = await sentCount(request, sender);
    await sendLetter(page, recipient);
    await expect(page.getByText('The sea has it. Your bottle is on its way.')).toBeVisible({
      timeout: 15_000,
    });
    await page.getByRole('button', { name: 'Continue to the map' }).click();
    await expect(page.locator('.release-fallback')).toHaveCount(0);
    expect(await sentCount(request, sender)).toBe(before + 1);
  });

  test('under reduced motion My Shore draws one frame and holds it', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await signIn(page, sender);
    await nav(page, 'My Shore').click();
    const shore = page.locator('.shore-scene.shore');
    await expect(shore).toHaveAttribute('data-scene-state', 'ready', { timeout: 20_000 });
    await expect(shore.locator('canvas')).toHaveCSS('opacity', '1');
    const held = await framesOf(shore);
    expect(held).toBeGreaterThan(0);
    await page.waitForTimeout(1500);
    expect(await framesOf(shore)).toBe(held);
  });
});
