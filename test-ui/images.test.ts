// An image Claude Code shows in a herdr-core terminal is drawn over its cells, on a phone that opens the
// terminal after it was sent (herdr-core's first paint doesn't have it), and in Peek, whose terminal xterm
// draws as text and not with WebGL.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, test } from 'bun:test';
import { devices, webkit, type Browser, type Page } from 'playwright';
import { request, startCore, startServer, waitUntil, type TestCore, type TestServer } from '../test/helpers.ts';
import { pageErrors, shot } from './harness.ts';

let core: TestCore;
let server: TestServer;
let browser: Browser;

beforeAll(async () => {
  core = startCore('images');
  server = await startServer({ config: { herdrBackend: 'core', herdrCoreSocket: core.socket } });
  browser = await webkit.launch();
});
afterAll(async () => {
  await browser?.close();
  await server?.close();
});

/** The colours drawn in the middle of a cell of the terminal, as [r, g, b, a]; null while nothing is drawn. */
const cells = (page: Page, at: [col: number, row: number][]) =>
  page.evaluate((at) => {
    const canvas = document.querySelector<HTMLCanvasElement>('canvas.term-images');
    const term = document.querySelector<any>('.peek-host, .term-host')?.briardrTerminal?.term;
    if (!canvas || canvas.hidden || canvas.dataset.images !== '1' || !term) return null;
    const [w, h] = [canvas.width / term.cols, canvas.height / term.rows];
    return at.map(([c, r]) => Array.from(canvas.getContext('2d')!.getImageData((c + 0.5) * w, (r + 0.5) * h, 1, 1).data));
  }, at);

test('an image sent before the phone opened the terminal is drawn over its cells, and follows them', async () => {
  const t = JSON.parse(core.hc('run', '--bg', 'python3', path.resolve('test/fixtures/image.py'))).address as string;
  await waitUntil('the agent', async () => (await request(server, 'GET', '/api/state')).json.model?.streams.some((x: any) => x.id === t && x.kind === 'agent'));
  const dir = path.join(server.dataDir, 'state', 'terminal-images');
  await waitUntil('the image', async () => (core.hc('keys', t, 'enter'), fs.existsSync(dir)));

  const ctx = await browser.newContext({ ...devices['iPhone 15 Pro'], ignoreHTTPSErrors: true, serviceWorkers: 'block' });
  const paired = server.run.auth.pair(server.run.auth.createPairingCode().code, 'images');
  await ctx.addCookies([{ name: '__Host-briardr', value: paired.cookie, domain: 'localhost', path: '/', secure: true, httpOnly: true, sameSite: 'Strict' }]);
  const page = await ctx.newPage();
  const errors = pageErrors(page);
  await page.goto(`${server.base}/stream/${t}`);
  await page.waitForSelector('[data-ownership=controlling]');

  const [red, blue, none] = [[255, 0, 0, 255], [0, 0, 255, 255], [0, 0, 0, 0]];
  const near = (a: number[], b: number[]) => a.every((v, i) => Math.abs(v - b[i]!) < 12);
  const drawn = async (what: string, at: [number, number][], want: number[][]) => {
    let got: number[][] | null = null;
    await waitUntil(what, async () => {
      got = await cells(page, at);
      return !!got && got.every((c, i) => near(c, want[i]!));
    }).catch((e) => assert.fail(`${e.message}: ${JSON.stringify(got)}`));
  };
  // 10x4 cells, red then blue; the cell after them is the program's own.
  await drawn('the image', [[2, 1], [7, 1], [10, 1]], [red, blue, none]);
  await shot(page, 'terminal-image');

  // A tap opens it full screen, as wide as the phone; a swipe down closes it.
  const viewer = page.getByRole('dialog', { name: 'Image' });
  const tapCell = async (col: number, row: number) => {
    const at = await page.evaluate(([c, r]) => {
      const term = document.querySelector<any>('.term-host').briardrTerminal.term;
      const box = document.querySelector('.term-host .xterm-screen')!.getBoundingClientRect();
      return { x: box.left + ((c! + 0.5) * box.width) / term.cols, y: box.top + ((r! + 0.5) * box.height) / term.rows };
    }, [col, row]);
    await page.touchscreen.tap(at.x, at.y);
  };
  await tapCell(11, 1); // beside it
  assert.equal(await viewer.count(), 0);
  await tapCell(2, 1);
  await viewer.waitFor();
  const img = viewer.locator('img');
  await waitUntil('the image loaded', () => img.evaluate((i: HTMLImageElement) => i.complete && i.naturalWidth === 200));
  const box = await img.boundingBox();
  assert.deepEqual([box!.width, box!.height], [page.viewportSize()!.width, page.viewportSize()!.height]);
  await shot(page, 'terminal-image-full');
  // WebKit has no way to send a real swipe or pinch: the page gets the pointer events of one.
  const finger = (type: string, id: number, x: number, y: number) =>
    viewer.evaluate((v, [type, pointerId, clientX, clientY]) => {
      v.setPointerCapture = () => {}; // refused for a pointer that isn't there
      v.dispatchEvent(new PointerEvent(type as string, { pointerId: pointerId as number, clientX: clientX as number, clientY: clientY as number, pointerType: 'touch', bubbles: true }));
    }, [type, id, x, y] as const);
  await finger('pointerdown', 1, 150, 300);
  await finger('pointerdown', 2, 250, 300);
  await finger('pointermove', 2, 350, 300);
  assert.ok(Math.abs((await img.boundingBox())!.width - 2 * box!.width) < 2, 'pinched to twice its size');
  await finger('pointermove', 2, 160, 300);
  await finger('pointerup', 2, 160, 300);
  await finger('pointerup', 1, 150, 300);
  await finger('pointerdown', 3, 150, 300);
  await finger('pointermove', 3, 155, 450);
  await finger('pointerup', 3, 155, 450);
  await viewer.waitFor({ state: 'detached' });
  await tapCell(7, 2);
  await viewer.getByRole('button', { name: 'Close' }).tap();
  await viewer.waitFor({ state: 'detached' });

  core.hc('keys', t, '-');
  await drawn('the image in 6x2 cells', [[2, 0], [3, 1], [7, 1]], [red, blue, none]);

  // Scrolled partly out: its last row is now at the top.
  core.hc('keys', t, 's');
  await drawn('the row that is left', [[2, 0], [3, 0], [2, 1]], [red, blue, none]);
  core.hc('keys', t, 'c');
  await waitUntil('nothing drawn', async () => await page.locator('canvas.term-images').evaluate((c: HTMLCanvasElement) => c.hidden));

  core.hc('keys', t, 'enter');
  await page.goto(`${server.base}/workspaces`);
  const more = page.locator('.stream-row').getByRole('button', { name: /More actions/ });
  await more.focus();
  await page.keyboard.press('Enter');
  await page.getByRole('menuitem', { name: /Peek/ }).click();
  await drawn('the image in Peek', [[2, 1], [7, 1], [10, 1]], [red, blue, none]);
  const bar = await page.evaluate(() => {
    const screen = document.querySelector<HTMLElement>('.peek-host .xterm-screen')!;
    const span = Array.from(screen.querySelectorAll('.xterm-rows span')).find((s) => s.textContent!.startsWith('|'))!;
    const cell = screen.getBoundingClientRect().width / document.querySelector<any>('.peek-host').briardrTerminal.term.cols;
    return (span.getBoundingClientRect().left - screen.getBoundingClientRect().left) / cell;
  });
  assert.ok(Math.abs(bar - 10) < 0.2, `what follows the image is in its own column: ${bar}`);
  await shot(page, 'terminal-image-peek');
  assert.deepEqual(errors, []);
  await ctx.close();
  core.hc('kill', t);
});
