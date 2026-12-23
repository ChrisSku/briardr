// Selecting text with a finger in a herdr-core terminal, whose history this device keeps: dragging past the
// top scrolls it, a swipe leaves the selection where it is, and output waits until the selection is gone.
import assert from 'node:assert/strict';
import { afterAll, beforeAll, test } from 'bun:test';
import { devices, webkit, type Browser } from 'playwright';
import { request, sleep, startCore, startServer, waitUntil, type TestCore, type TestServer } from '../test/helpers.ts';

let core: TestCore;
let server: TestServer;
let browser: Browser;

beforeAll(async () => {
  core = startCore('selection');
  server = await startServer({ config: { herdrBackend: 'core', herdrCoreSocket: core.socket } });
  browser = await webkit.launch();
});
afterAll(async () => {
  await browser?.close();
  await server?.close();
});

test('a selection in a herdr-core terminal grows into its history, stays while it scrolls, and holds the output', async () => {
  // A line whenever Enter is pressed, after 100 of them.
  const program = 'for i in $(seq 1 100); do echo "row $i end"; done; while read -r x; do echo "more output"; done';
  const t = JSON.parse(core.hc('run', '--bg', 'bash', '-c', program)).address as string;
  await waitUntil('the terminal', async () => (await request(server, 'GET', '/api/state')).json.model?.streams.some((x: any) => x.id === t));

  const ctx = await browser.newContext({ ...devices['iPhone 15 Pro'], ignoreHTTPSErrors: true, serviceWorkers: 'block' });
  const paired = server.run.auth.pair(server.run.auth.createPairingCode().code, 'selection');
  await ctx.addCookies([{ name: '__Host-briardr', value: paired.cookie, domain: 'localhost', path: '/', secure: true, httpOnly: true, sameSite: 'Strict' }]);
  const page = await ctx.newPage();
  await page.goto(`${server.base}/stream/${t}`);
  await page.waitForSelector('[data-ownership=controlling]');

  const state = () =>
    page.evaluate(() => {
      const { term } = document.querySelector<any>('.term-host').briardrTerminal;
      const buf = term.buffer.active;
      const rows = Array.from({ length: buf.length }, (_, r) => buf.getLine(r).translateToString(true) as string);
      return { rows, top: buf.viewportY as number, bottom: buf.baseY as number, selected: term.getSelection() as string };
    });
  await waitUntil('the rows', async () => (await state()).rows.some((r) => r.includes('row 100 end')));
  await sleep(500); // the size it takes for this phone
  const xterm = page.locator('.term-screen .xterm-screen');
  const at = (col: number, row: number) =>
    page.evaluate(([c, r]) => {
      const g = document.querySelector<any>('.term-host').briardrTerminal.grid();
      return { pointerId: 7, clientX: g.left + (c! + 0.5) * g.w, clientY: g.top + (r! + 0.5) * g.h, pointerType: 'touch', isPrimary: true };
    }, [col, row]);

  // From "row 95" up past the top, where the finger stays until some of the history has gone by.
  const before = await state();
  const row = before.rows.findIndex((r) => r.startsWith('row 95 ')) - before.top;
  await xterm.dispatchEvent('pointerdown', await at(1, row));
  await waitUntil('the word', async () => (await state()).selected === 'row');
  await xterm.dispatchEvent('pointermove', await at(1, -1));
  await waitUntil('the history to scroll', async () => (await state()).top < before.top - 5);
  await xterm.dispatchEvent('pointerup', await at(1, -1));
  const grown = await state();
  assert.match(grown.selected, /^row \d+ end\n/);
  assert.match(grown.selected, /\nrow 95$|\nrow$/, 'up to the word it began with');
  assert.ok(grown.selected.split('\n').length > row + 5, 'more than fits above on the screen');
  await sleep(200);
  assert.equal((await state()).top, grown.top, 'it stops scrolling when the finger lifts');

  // Output waits; a swipe scrolls the history under the selection.
  core.hc('keys', t, 'enter');
  await page.getByText('Paused while you select').waitFor();
  await xterm.dispatchEvent('pointerdown', await at(3, 12));
  await xterm.dispatchEvent('pointermove', await at(3, 9));
  await xterm.dispatchEvent('pointermove', await at(3, 6));
  await xterm.dispatchEvent('pointerup', await at(3, 6));
  const swiped = await state();
  assert.ok(swiped.top > grown.top, 'scrolled down');
  assert.equal(swiped.selected, grown.selected);
  assert.ok(!swiped.rows.some((r) => r.includes('more output')));

  await page.getByRole('button', { name: 'Select all' }).click();
  assert.match((await state()).selected, /row 1 end\n[^]*row 100 end$/);
  await xterm.dispatchEvent('pointerdown', await at(3, 6));
  await xterm.dispatchEvent('pointerup', await at(3, 6));
  await waitUntil('the output', async () => (await state()).rows.some((r) => r.includes('more output')));
  assert.equal((await state()).selected, '');
  await ctx.close();
});
