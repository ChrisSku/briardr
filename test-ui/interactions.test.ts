// Browser interaction checks in WebKit (Safari's engine) at iPhone size, against an in-process
// Briardr server and the test run's own Herdr session. Verifies what actually reaches the program.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, onTestFinished, test } from 'bun:test';
import { promisify } from 'node:util';
import { devices, webkit, type Browser, type BrowserContext, type Locator, type Page } from 'playwright';
import { closeWorkspace, herdr, holdTitle, request, SESSION, sleep, standInAgents, startServer, testPane, WAIT, waitUntil, type TestServer } from '../test/helpers.ts';

let s: TestServer;
/** The host as the server under test describes it before pairing: the "Mac" on macOS, the "server" on Linux
 *  (CI). The client words its messages after it, and only a Mac dictates (the Enter key's hold). */
let host: { noun: string; platform: string };
let browser: Browser;
let ws: { pane: string; workspace: string; dir: string };
const rawecho = path.resolve('test/fixtures/rawecho.py');

beforeAll(async () => {
  s = await startServer({ pair: false });
  host = (await request(s, 'GET', '/api/session', undefined, { cookie: false })).json.host;
  ws = testPane('briardr-ui');
  herdr('pane', 'rename', ws.pane, 'ui target');
  herdr('pane', 'send-keys', ws.pane, 'ctrl+]', 'ctrl+c'); // a clean shell prompt
  await s.run.herdr.refresh();
  browser = await webkit.launch();
});
afterAll(async () => {
  await browser?.close();
  closeWorkspace(ws.workspace);
  await s.close();
});

let pairedViaUi = false;

/** `serviceWorkers: 'block'` for a test that answers the page's requests itself (`page.route`): a page its
 *  service worker controls sends them past the test. */
async function device(profile: 'iphone' | 'mac' = 'iphone', name = 'ui', serviceWorkers: 'allow' | 'block' = 'allow'): Promise<{ ctx: BrowserContext; page: Page }> {
  const base = profile === 'iphone' ? devices['iPhone 15 Pro'] : { viewport: { width: 1280, height: 800 } };
  const ctx = await browser.newContext({ ...base, ignoreHTTPSErrors: true, locale: 'en-US', serviceWorkers });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => console.log('pageerror', e.message));
  if (!pairedViaUi) {
    // The first device pairs through the real pairing screen.
    pairedViaUi = true;
    await page.goto(s.base + '/');
    const { code } = s.run.auth.createPairingCode();
    await page.getByLabel('Pairing code').fill(code);
    await page.getByLabel('Name for this device').fill(name);
    await page.getByRole('button', { name: 'Sign in' }).click();
  } else {
    // Others get a device cookie directly: the HTTP pairing route is rate-limited (10 per 15 min),
    // which these many test devices would otherwise trip.
    const p = s.run.auth.pair(s.run.auth.createPairingCode().code, name);
    if (!p.ok) throw new Error('pairing failed');
    await ctx.addCookies([{ name: '__Host-briardr', value: p.cookie, domain: 'localhost', path: '/', secure: true, httpOnly: true, sameSite: 'Strict' }]);
    await page.goto(s.base + '/agents');
  }
  await page.waitForSelector('.count-strip');
  await page.waitForLoadState('load');
  return { ctx, page };
}

async function openTarget(page: Page) {
  await page.goto(s.base + '/workspaces');
  await page.locator('.tree-streams .row-main', { hasText: 'ui target' }).click();
  await page.waitForSelector('[data-ownership=controlling]', { timeout: 10_000 });
}

// Each echo program run has a number, which it prints with READY and DONE: until `clear` runs, the last
// run's READY is still on the screen, and a key typed before the program reads keys is lost.
let echoes = 0;
let echoing = false;
/** Start the byte-echo program in the pane (from the API side, not the UI under test); `--kitty` turns
 *  on the kitty keyboard protocol in it. Returns once it reads keys. */
async function startEcho(mode: '' | '--kitty' = '') {
  const n = ++echoes;
  herdr('pane', 'run', ws.pane, `clear; python3 ${rawecho} ${mode} ${n}`);
  await waitUntil(`echo program ${n} to start`, async () => new RegExp(`READY ${n}\\b`).test(await paneText('recent', 10)));
  echoing = true;
}
/** Quit whatever the pane runs and wait until its shell answers: a command typed before the prompt is back
 *  (a fixed sleep has run out on a busy machine) is lost, and the echo program never starts.
 *  The shell is asked again when no answer shows. An answer can be printed and gone: when the last test's
 *  page gives up control, the pane goes back to its own size, which on a busy machine can still be under way
 *  after `ctx.close()` returned, and zsh redraws its prompt after a resize one line too high, over the answer. */
let syncs = 0;
async function settleShell() {
  for (const t0 = Date.now(); ; ) {
    const n = 1000 + ++syncs;
    herdr('pane', 'send-keys', ws.pane, 'ctrl+]', 'ctrl+c');
    // The sum is only in the output: the typed command, which the pane shows too, doesn't contain it.
    herdr('pane', 'run', ws.pane, `echo SYNC-$((${n - 1}+1))`);
    const answered = await waitUntil('the shell to answer', async () => new RegExp(`SYNC-${n}\\b`).test(await paneText('recent', 10)), 2000).then(() => true, () => false);
    if (answered) return;
    if (Date.now() - t0 > WAIT) throw new Error('timed out waiting for the shell to answer');
  }
}
/** Quit the echo program, if it runs, and wait until it has: what's typed next goes to the shell. */
async function stopEcho() {
  if (!echoing) return;
  echoing = false;
  herdr('pane', 'send-keys', ws.pane, 'ctrl+]');
  await waitUntil(`echo program ${echoes} to quit`, async () => new RegExp(`DONE ${echoes}\\b`).test(await paneText('recent', 10)));
}
// Polling reads the pane asynchronously: the Briardr server under test runs in this process, and a
// synchronous `herdr` call would freeze it (and its WebSockets) on every poll.
const run = promisify(execFile);
async function paneText(source: 'recent' | 'recent-unwrapped', lines: number): Promise<string> {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('HERDR_')) env[k] = v;
  const { stdout } = await run('herdr', ['--session', SESSION, 'pane', 'read', ws.pane, '--source', source, '--lines', String(lines)], { env, encoding: 'utf8' });
  try {
    return JSON.stringify(JSON.parse(stdout));
  } catch {
    return stdout;
  }
}
async function bytesSeen(): Promise<string[]> {
  // Only output after the running echo program's READY: earlier ones leave BYTES lines in the pane.
  const text = await paneText('recent-unwrapped', 80);
  const at = text.lastIndexOf(`READY ${echoes}`);
  if (at < 0) return [];
  return text.slice(at)
    .split('\n')
    .filter((l) => l.startsWith('BYTES '))
    .map((l) => l.slice(6).trim());
}
async function expectBytes(hex: string, ms = WAIT) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if ((await bytesSeen()).join('').includes(hex)) return;
    await sleep(100);
  }
  assert.fail(`expected bytes ${hex}; saw ${(await bytesSeen()).slice(-6).join(' ')}`);
}
const hex = (s: string) => Buffer.from(s, 'latin1').toString('hex');

/** The screen point `offset` cells into `needle` in the page's terminal, once it shows there; lines with the
 *  typed command (`echo`, `printf`) don't count. Rendering is WebGL, so there's no text in the DOM. Run the
 *  command after the page takes control: a resize after it makes zsh redraw a wrapped prompt over the line
 *  above it. */
async function cellOf(page: Page, needle: string, offset = 2): Promise<{ x: number; y: number }> {
  let pt: { x: number; y: number } | null = null;
  const find = () =>
    page.evaluate(
      ([needle, offset]) => {
        const ctl = (document.querySelector('.term-host') as any).briardrTerminal;
        const buf = ctl.term.buffer.active;
        for (let r = 0; r < ctl.term.rows; r++) {
          const text = buf.getLine(buf.viewportY + r)?.translateToString(true) || '';
          const c = text.indexOf(needle);
          if (c >= 0 && !text.includes('echo') && !text.includes('printf')) {
            const screen = document.querySelector('.xterm-screen')!.getBoundingClientRect();
            const cell = ctl.cell();
            return { x: screen.left + (c + offset) * cell.w, y: screen.top + (r + 0.5) * cell.h };
          }
        }
        return null;
      },
      [needle, offset] as const,
    );
  await waitUntil(`${needle} in the terminal`, async () => !!(pt = await find()), 10_000);
  return pt!;
}

/** Simulates the on-screen keyboard: the visual viewport loses `height` px at the bottom (0 hides it). */
async function showKeyboard(page: Page, height: number) {
  await page.evaluate((h) => {
    if (h) Object.defineProperty(window.visualViewport!, 'height', { value: innerHeight - h, configurable: true });
    else delete (window.visualViewport as any).height;
    window.visualViewport!.dispatchEvent(new Event('resize'));
  }, height);
  await sleep(100);
}
/** Asserts that each element ends above a keyboard `height` px tall. */
async function aboveKeyboard(page: Page, height: number, els: Record<string, Locator>) {
  const top = page.viewportSize()!.height - height;
  for (const [name, el] of Object.entries(els)) {
    const b = (await el.boundingBox())!;
    assert.ok(b.y + b.height <= top + 0.5, `${name} ends at ${b.y + b.height}, under the keyboard at ${top}`);
  }
}

/** Swipes a finger down the terminal from (x, y0) across `rows` row boundaries; returns the wheel events
 *  the program got. */
async function swipe(page: Page, x: number, y0: number, rows: number): Promise<string[]> {
  const host = page.locator('.term-host');
  const cellH = await page.evaluate(() => (document.querySelector('.term-host') as any).briardrTerminal.cell().h);
  const at = (y: number) => ({ pointerId: 3, clientX: x, clientY: y, pointerType: 'touch', isPrimary: true });
  const before = (await bytesSeen()).join('');
  await host.dispatchEvent('pointerdown', at(y0));
  const total = (rows + 0.5) * cellH; // cross exactly `rows` row boundaries
  for (let i = 1; i <= 10; i++) await host.dispatchEvent('pointermove', at(y0 + (i * total) / 10));
  await host.dispatchEvent('pointerup', at(y0 + total));
  await sleep(600);
  const added = (await bytesSeen()).join('').slice(before.length);
  return Buffer.from(added, 'hex').toString('latin1').match(/\x1b\[<64;(\d+);(\d+)M/g) || [];
}

/** Taps the terminal as iOS delivers a tap: the finger's pointer events, then a mousedown, which moves
 *  the focus unless it's cancelled. Returns whether it was. The tap misses links (a tap opens one), so
 *  what earlier tests left on the screen doesn't matter. */
async function tapTerminal(page: Page): Promise<boolean> {
  const screen = page.locator('.term-screen .xterm-screen'); // xterm's own element, where a tap lands
  const at = await screen.evaluate((el) => {
    const ctl = (el.closest('.term-host') as any).briardrTerminal;
    const r = el.getBoundingClientRect();
    const { w, h } = ctl.cell();
    let row = 0;
    while (row < ctl.term.rows - 1 && ctl.linkAt(2, row)) row++;
    return { pointerId: 4, clientX: r.x + 2.5 * w, clientY: r.y + (row + 0.5) * h, pointerType: 'touch', isPrimary: true };
  });
  await screen.dispatchEvent('pointerdown', at);
  await screen.dispatchEvent('pointerup', at);
  return screen.evaluate((el, { clientX, clientY }) => !el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX, clientY })), at);
}

const typingInTerminal = (page: Page) => page.evaluate(() => !!document.activeElement?.classList.contains('xterm-helper-textarea'));

describe('terminal input (iPhone)', () => {
  let page: Page;
  let ctx: BrowserContext;
  beforeAll(async () => {
    ({ ctx, page } = await device('iphone', 'iphone-ui'));
    await openTarget(page);
  });
  afterAll(async () => {
    await ctx.close();
  });
  // On a phone, the key bar's keyboard key is the way to type in the terminal.
  const openKeyboard = () => page.getByRole('button', { name: 'Show keyboard' }).click();
  // Each test gets its own echo program, so no test depends on what an earlier one typed.
  beforeEach(() => startEcho());
  // These tests share one page: close anything a test (or its failure) left open, so it can't block
  // the next one.
  afterEach(async () => {
    await stopEcho();
    for (let i = 0; i < 4; i++) {
      const close = page.locator('.sheet-head [aria-label="Close"]');
      if (await close.count()) await close.first().click();
      else if (await page.locator('[role=menu]').count()) await page.keyboard.press('Escape');
      else break;
    }
  });

  test('typing goes to the program; the bar’s Enter is a carriage return', async () => {
    await openKeyboard();
    await page.keyboard.type('hi');
    await expectBytes(hex('h'));
    await expectBytes(hex('i'));
    await page.getByRole('button', { name: host.platform === 'macos' ? 'Enter. Hold to dictate.' : 'Enter', exact: true }).click();
    await expectBytes('0d');
  });

  test('a tapped Control modifier applies to the next key only', async () => {
    await page.getByRole('button', { name: 'Control', exact: true }).click();
    await openKeyboard();
    await page.keyboard.type('c');
    await expectBytes('03'); // ctrl+c
    await page.keyboard.type('c');
    await expectBytes(hex('c'));
  });

  test('Command reaches the program as a super chord', async () => {
    // Herdr 0.9.4 and newer send super chords only to a program that turned on a keyboard protocol.
    await stopEcho();
    await startEcho('--kitty');
    await page.getByRole('button', { name: 'Command', exact: true }).click();
    await openKeyboard();
    await page.keyboard.type('a');
    await expectBytes(hex('\x1b[97;9u')); // kitty protocol: a, modifiers 1 + super(8)
    await page.getByRole('button', { name: 'Command', exact: true }).click();
    await page.keyboard.type('Z');
    await expectBytes(hex('\x1b[122;10u')); // the unshifted z, modifiers 1 + shift(1) + super(8)
    await page.getByRole('button', { name: 'Command', exact: true }).click();
    await page.getByRole('button', { name: 'esc (Escape)', exact: true }).click();
    await expectBytes(hex('\x1b[27;9u'));
  });

  test('Jump opens under the header, and its field stays put while the list shrinks', async () => {
    await page.getByRole('button', { name: 'Jump to a stream' }).click();
    const field = page.getByLabel('Search streams');
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Search streams');
    const head = (await page.locator('.stream-head').boundingBox())!;
    const sheet = (await page.locator('.sheet.jump').boundingBox())!;
    assert.ok(sheet.y >= head.y + head.height && sheet.y <= head.y + head.height + 16, `sheet top ${sheet.y} just under header ${head.y + head.height}`);
    const before = (await field.boundingBox())!.y;
    await field.fill('no stream is called this');
    await page.getByText('No matching streams.').waitFor();
    assert.equal((await field.boundingBox())!.y, before);
    // With the on-screen keyboard up, the sheet ends above it.
    await showKeyboard(page, 300);
    await field.fill('');
    await sleep(100);
    await aboveKeyboard(page, 300, { sheet: page.locator('.sheet.jump') });
    await showKeyboard(page, 0);
  });

  test('sheets over the terminal sit on the on-screen keyboard: their fields and buttons stay above it', async () => {
    await page.getByRole('button', { name: 'Stream actions' }).click();
    await page.getByRole('menuitem', { name: 'Rename' }).click();
    const rename = page.getByRole('dialog', { name: 'Rename stream' });
    await page.waitForFunction(() => document.activeElement?.closest('[role=dialog]'));
    await showKeyboard(page, 300);
    try {
      await aboveKeyboard(page, 300, { 'Rename field': rename.getByLabel('Name'), Save: rename.getByRole('button', { name: 'Save' }) });
      await rename.getByRole('button', { name: 'Cancel' }).click();
      await page.getByRole('button', { name: 'Insert text, image or file' }).click();
      await page.getByRole('menuitem', { name: /Paste text/ }).click();
      const paste = page.getByRole('dialog', { name: 'Paste text' });
      await page.waitForFunction(() => document.activeElement?.classList.contains('paste-area'));
      await sleep(100);
      // The sheet fits above the keyboard; its text field starts in view and the sheet body scrolls.
      await aboveKeyboard(page, 300, { 'Paste sheet': paste, Insert: paste.getByRole('button', { name: 'Insert', exact: true }) });
      const area = (await paste.getByLabel('Text to paste').boundingBox())!;
      assert.ok(area.y + 60 <= page.viewportSize()!.height - 300, `text field starts at ${area.y}`);
    } finally {
      await showKeyboard(page, 0);
    }
  });

  test('in a Home Screen app, whose innerHeight shrinks with the keyboard, the Rename sheet still sits on it', async () => {
    // Once iOS has scrolled the page to reveal a field low on the screen, a Home Screen app's innerHeight
    // shrinks to the visual viewport's height; the layout viewport stays as it was.
    await page.evaluate(() => {
      (window as any).__innerHeight = Object.getOwnPropertyDescriptor(window, 'innerHeight');
      Object.defineProperty(window, 'innerHeight', { get: () => window.visualViewport!.height, configurable: true });
    });
    try {
      await page.getByRole('button', { name: 'Stream actions' }).click();
      await page.getByRole('menuitem', { name: 'Rename' }).click();
      const rename = page.getByRole('dialog', { name: 'Rename stream' });
      await page.waitForFunction(() => document.activeElement?.closest('[role=dialog]'));
      await showKeyboard(page, 300);
      await aboveKeyboard(page, 300, { 'Rename field': rename.getByLabel('Name'), Save: rename.getByRole('button', { name: 'Save' }) });
      await rename.getByRole('button', { name: 'Cancel' }).click();
    } finally {
      await showKeyboard(page, 0);
      await page.evaluate(() => {
        const own = (window as any).__innerHeight;
        if (own) Object.defineProperty(window, 'innerHeight', own);
        else delete (window as any).innerHeight;
      });
    }
  });

  test('zooming the page isn’t taken for the keyboard, which is still seen on a zoomed page', async () => {
    const bottom = () => page.locator('.term-host').evaluate((h) => Math.round(h.getBoundingClientRect().bottom));
    /** The visual viewport on a page zoomed to twice its size and moved down, with a keyboard `kb` px tall. */
    const zoom = async (kb: number | null) => {
      await page.evaluate((kb) => {
        const vv = window.visualViewport as any;
        const now = kb === null ? {} : { scale: 2, height: (document.documentElement.clientHeight - kb) / 2, offsetTop: 120 };
        for (const k of ['scale', 'height', 'offsetTop']) {
          delete vv[k];
          if (k in now) Object.defineProperty(vv, k, { value: (now as any)[k], configurable: true });
        }
        vv.dispatchEvent(new Event('resize'));
      }, kb);
      await sleep(100);
    };
    const before = await bottom();
    try {
      await zoom(0);
      assert.equal(await bottom(), before, 'the terminal keeps its height');
      await zoom(300);
      assert.ok((await bottom()) <= page.viewportSize()!.height - 300, 'the terminal ends above the keyboard');
    } finally {
      await zoom(null);
    }
    assert.equal(await bottom(), before);
  });

  test('the on-screen keyboard resizes the pane to the rows above it, so a full-screen program fits', async () => {
    const size = () => page.evaluate(() => {
      const { term } = (document.querySelector('.term-host') as any).briardrTerminal;
      return { cols: term.cols as number, rows: term.rows as number };
    });
    const full = await size();
    await showKeyboard(page, 300);
    try {
      await aboveKeyboard(page, 300, { 'key bar': page.locator('.keybar-wrap') });
      // The keys sit on the keyboard, like a row of it.
      const enter = (await page.locator('.key-enter').boundingBox())!;
      const kbTop = page.viewportSize()!.height - 300;
      assert.ok(kbTop - (enter.y + enter.height) <= 3, `Enter ends at ${enter.y + enter.height}, the keyboard starts at ${kbTop}`);
      await waitUntil('the pane to take the rows above the keyboard', async () => (await size()).rows < full.rows);
      // All of it is in view: its top under the tabs, its bottom on the key bar.
      const screen = (await page.locator('.term-shift').boundingBox())!;
      const host = (await page.locator('.term-host').boundingBox())!;
      const bar = (await page.locator('.keybar-wrap').boundingBox())!;
      assert.ok(screen.y >= host.y, `the screen starts at ${screen.y}, above the terminal at ${host.y}`);
      assert.ok(Math.abs(screen.y + screen.height - bar.y) < 4, `the screen ends at ${screen.y + screen.height}, the key bar starts at ${bar.y}`);
      // The program sees the new size.
      const { cols, rows } = await size();
      await stopEcho();
      herdr('pane', 'run', ws.pane, 'clear; stty size');
      await waitUntil(`stty size to print ${rows} ${cols}`, async () => (await paneText('recent', 10)).includes(`${rows} ${cols}`), 10_000);
    } finally {
      await showKeyboard(page, 0);
      await waitUntil('the pane to take its full size back', async () => (await size()).rows === full.rows);
      await startEcho(); // the shell has the pane; afterEach stops the echo program
    }
  });

  test('tapping the stream name, or the space after it, opens Jump', async () => {
    const isOpen = () => page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Search streams');
    const closed = () => page.locator('.sheet.jump').waitFor({ state: 'detached' });
    if (await page.locator('.sheet.jump').count()) {
      await page.keyboard.press('Escape');
      await closed();
    }
    await page.locator('.stream-head h1').click();
    await isOpen();
    await page.keyboard.press('Escape');
    await closed();
    const main = (await page.locator('.stream-head .head-main').boundingBox())!;
    await page.mouse.click(main.x + main.width - 4, main.y + main.height / 2);
    await isOpen();
    await page.keyboard.press('Escape');
    await closed();
  });

  test('Full screen gives the header’s and tabs’ rows to the pane; the button in the top right corner brings them back', async () => {
    const rows = () => page.evaluate(() => (document.querySelector('.term-host') as any).briardrTerminal.term.rows as number);
    const before = await rows();
    await page.getByRole('button', { name: 'Stream actions' }).click();
    await page.getByRole('menuitem', { name: 'Full screen' }).click();
    const exit = page.getByRole('button', { name: 'Exit full screen' });
    await exit.waitFor();
    assert.equal(await page.locator('.stream-head').count(), 0);
    assert.equal(await page.getByRole('tablist').count(), 0);
    await waitUntil('the pane to grow into the header’s rows', async () => (await rows()) > before);
    const b = (await exit.boundingBox())!;
    assert.ok(b.y < 60 && b.x + b.width > page.viewportSize()!.width - 10, `exit button at ${b.x},${b.y}`);
    await exit.click();
    await page.locator('.stream-head').waitFor();
    await page.getByRole('tablist').waitFor();
    await waitUntil('the pane to give the rows back', async () => (await rows()) === before);
  });

  test('a double-tapped modifier locks; holding a modifier forms a chord', async () => {
    const ctrl = page.locator('.keys-main .mod').nth(0); // stable: its accessible name changes with state
    await ctrl.click();
    await ctrl.click(); // double tap → locked
    assert.equal(await ctrl.getAttribute('aria-label'), 'Control, locked');
    await openKeyboard();
    await page.keyboard.type('a');
    await page.keyboard.type('b');
    await expectBytes('0102'); // ctrl+a, ctrl+b: still locked
    await ctrl.click(); // unlock
    assert.equal(await ctrl.getAttribute('aria-label'), 'Control');
    // Hold Option while pressing Escape on the bar → alt+esc chord; releasing ends it.
    const opt = page.locator('.keys-main .mod').nth(1);
    const box = (await opt.boundingBox())!;
    await opt.dispatchEvent('pointerdown', { pointerId: 21, clientX: box.x + 5, clientY: box.y + 5, pointerType: 'touch', isPrimary: false });
    await sleep(400);
    assert.equal(await opt.getAttribute('aria-label'), 'Option, held');
    await page.getByRole('button', { name: 'esc (Escape)', exact: true }).click();
    await expectBytes('1b1b');
    await opt.dispatchEvent('pointerup', { pointerId: 21, pointerType: 'touch', isPrimary: false });
    assert.equal(await opt.getAttribute('aria-label'), 'Option');
  });

  test('Escape and Tab keys; arrows use the program’s cursor-key mode', async () => {
    await page.getByRole('button', { name: 'esc (Escape)', exact: true }).click();
    await expectBytes('1b');
    await page.getByRole('button', { name: 'tab (Tab)', exact: true }).click();
    await expectBytes('09');
    await page.getByRole('button', { name: 'Shift-Tab', exact: true }).click();
    await expectBytes(hex('\x1b[Z'));
    await page.getByRole('button', { name: '|', exact: true }).click();
    await expectBytes(hex('|'));
    await page.getByRole('button', { name: 'Control-D', exact: true }).click();
    await expectBytes('04');
    await page.locator('.arrowpad button.sr-only', { hasText: 'Arrow up' }).dispatchEvent('click');
    await expectBytes(hex('\x1bOA')); // application cursor mode, as the program requested
  });

  test('a tap between the bar’s keys, on its edge or on the arrow pad leaves focus in the terminal (the keyboard stays up)', async () => {
    await openKeyboard();
    const typing = () => page.evaluate(() => document.activeElement?.classList.contains('xterm-helper-textarea'));
    assert.ok(await typing(), 'the terminal has focus');
    const [a, b] = [(await page.locator('.keys-top .key').nth(0).boundingBox())!, (await page.locator('.keys-top .key').nth(1).boundingBox())!];
    const main = (await page.locator('.keys-main .key').first().boundingBox())!;
    const bar = (await page.locator('.keybar').boundingBox())!;
    for (const [where, x, y] of [
      ['between two keys', (a.x + a.width + b.x) / 2, a.y + a.height / 2],
      ['between the rows', a.x + a.width / 2, (a.y + a.height + main.y) / 2],
      ['on the bar’s edge', bar.x + 2, bar.y + 2],
    ] as const) {
      await page.mouse.click(x, y);
      assert.ok(await typing(), `a tap ${where} took focus from the terminal`);
    }
    // iOS clicks a tap on the arrow pad, which isn't a button, late, with a mousedown that would take focus.
    const cancelled = await page.locator('.pad').evaluate((el) => !el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true })));
    assert.ok(cancelled, 'a mousedown on the arrow pad would take focus from the terminal');
  });

  test('Delete sits above Enter, as wide; a tap deletes once, holding keeps deleting', async () => {
    const del = page.locator('.key-delete');
    const [d, e] = [(await del.boundingBox())!, (await page.locator('.key-enter').boundingBox())!];
    assert.ok(Math.abs(d.x - e.x) < 1 && Math.abs(d.width - e.width) < 1, `Delete ${d.x}+${d.width} lines up with Enter ${e.x}+${e.width}`);
    assert.equal(await page.getByRole('button', { name: 'Control-Z', exact: true }).count(), 0);
    const count = async () => (await bytesSeen()).join('').split('7f').length - 1;
    const before = await count();
    await del.click();
    await expectBytes('7f');
    await sleep(500);
    assert.equal((await count()) - before, 1, 'one tap, one backspace');
    await del.dispatchEvent('pointerdown', { pointerId: 12, pointerType: 'touch', isPrimary: true });
    await sleep(900);
    await del.dispatchEvent('pointerup', { pointerId: 12, pointerType: 'touch', isPrimary: true });
    await sleep(300);
    assert.ok((await count()) - before >= 4, `held Delete repeated (${(await count()) - before - 1} more)`);
  });

  test('the drag-to-repeat arrow pad sends repeated arrows while held', async () => {
    const pad = page.locator('.arrowpad .pad');
    const box = (await pad.boundingBox())!;
    const before = (await bytesSeen()).join('').split(hex('\x1bOC')).length;
    await pad.dispatchEvent('pointerdown', { pointerId: 9, clientX: box.x + box.width / 2, clientY: box.y + box.height / 2, pointerType: 'touch', isPrimary: true });
    await pad.dispatchEvent('pointermove', { pointerId: 9, clientX: box.x + box.width / 2 + 30, clientY: box.y + box.height / 2, pointerType: 'touch', isPrimary: true });
    await sleep(900);
    await pad.dispatchEvent('pointerup', { pointerId: 9, pointerType: 'touch', isPrimary: true });
    await sleep(300);
    const count = (await bytesSeen()).join('').split(hex('\x1bOC')).length - before;
    assert.ok(count >= 3, `right arrow repeated (${count} times)`);
  });

  test('Paste text is reviewed, inserted as one bracketed paste, and never submitted', async () => {
    await page.getByRole('button', { name: 'Insert text, image or file' }).click();
    await page.getByRole('menuitem', { name: /Paste text/ }).click();
    const area = page.getByLabel('Text to paste');
    // The sheet focuses its text field (and doesn't move focus away while you type).
    await page.waitForFunction(() => document.activeElement?.classList.contains('paste-area'));
    await area.fill('line one\nline two');
    assert.equal(await area.inputValue(), 'line one\nline two');
    await page.getByRole('button', { name: 'Insert', exact: true }).click();
    await expectBytes(hex('\x1b[200~line one\nline two\x1b[201~'));
    await sleep(300);
    assert.ok(!(await bytesSeen()).slice(-2).join('').endsWith('0d'), 'no Enter after the paste');
  });

  test('Compose keeps a draft, inserts it as one bracketed paste without Enter, and offers it again', async () => {
    const compose = page.getByRole('dialog', { name: 'Compose' });
    const area = compose.getByLabel('Message for ui target');
    const open = async () => {
      await page.getByRole('button', { name: 'Insert text, image or file' }).click();
      await page.getByRole('menuitem', { name: /Compose/ }).click();
      await page.waitForFunction(() => document.activeElement?.classList.contains('compose-area'));
    };
    await open();
    // A text field of the device: autocorrection and capitals stay on, and iOS doesn't zoom into it.
    assert.equal(await area.getAttribute('autocorrect'), null);
    assert.equal(await area.getAttribute('autocapitalize'), null);
    assert.ok(parseFloat(await area.evaluate((e) => getComputedStyle(e).fontSize)) >= 16);
    await area.fill('Check the login test,\nthen fix it');
    await compose.getByRole('button', { name: 'Close' }).click();
    await sleep(300);
    assert.ok(!Buffer.from((await bytesSeen()).join(''), 'hex').toString('latin1').includes('login test'), 'closing inserts nothing');

    await open();
    assert.equal(await area.inputValue(), 'Check the login test,\nthen fix it', 'the draft is back');
    await compose.getByRole('button', { name: 'Insert', exact: true }).click();
    await expectBytes(hex('\x1b[200~Check the login test,\nthen fix it\x1b[201~'));
    await sleep(300);
    assert.ok(!(await bytesSeen()).slice(-2).join('').endsWith('0d'), 'no Enter after the message');

    await open();
    assert.equal(await area.inputValue(), '', 'an inserted message leaves no draft');
    await compose.getByRole('button', { name: 'Check the login test, then fix it' }).click();
    assert.equal(await area.inputValue(), 'Check the login test,\nthen fix it');
    await area.fill('');
    await compose.getByRole('button', { name: 'Clear', exact: true }).click();
    assert.equal(await compose.locator('.compose-recent').count(), 0);
  });

  test('an image is reviewed, made a PNG within 4096 px, uploaded privately, and its path inserted without Enter', async () => {
    await page.getByRole('button', { name: 'Insert text, image or file' }).click();
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('menuitem', { name: /Select image/ }).click();
    await (await chooser).setFiles(path.resolve('test/fixtures/big-photo.jpg'));
    await page.getByText(/× \d+ px PNG/).waitFor();
    const info = await page.locator('.upload-preview .hint').textContent();
    const [w, h] = info!.match(/(\d+) × (\d+)/)!.slice(1).map(Number);
    assert.ok(Math.max(w, h) <= 4096, `scaled to ${w}×${h}`);
    assert.match(info!, /camera and location details removed/);
    await page.getByRole('button', { name: 'Upload and insert path' }).click();
    await page.getByRole('dialog').waitFor({ state: 'detached' });
    let m: RegExpMatchArray | undefined;
    for (let i = 0; i < 40 && !m; i++) {
      await sleep(100);
      const all = Buffer.from((await bytesSeen()).join(''), 'hex').toString('latin1');
      m = [...all.matchAll(/\x1b\[200~(.*?)\x1b\[201~/gs)].filter((x) => x[1].includes('briardr-uploads')).pop();
    }
    assert.ok(m, 'path inserted as one bracketed paste');
    const p = m![1].replace(/^'|'$/g, '');
    assert.match(p, /briardr-uploads\/[0-9a-f]{24}\/big-photo\.png$/);
    const fs = await import('node:fs');
    assert.equal(fs.statSync(p).mode & 0o777, 0o600);
    const head = fs.readFileSync(p).subarray(0, 24);
    assert.equal(head.toString('latin1', 1, 4), 'PNG');
    assert.ok(Math.max(head.readUInt32BE(16), head.readUInt32BE(20)) <= 4096);
    assert.ok(!fs.readFileSync(p).includes(Buffer.from('Exif')), 'no EXIF metadata');
    await sleep(300);
    assert.ok(!(await bytesSeen()).join('').endsWith('0d'), 'Enter was not pressed');
  });

  test('several files picked at once are uploaded, and their paths inserted in order as one paste without Enter', async () => {
    await page.getByRole('button', { name: 'Insert text, image or file' }).click();
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('menuitem', { name: /Select file/ }).click();
    await (await chooser).setFiles([
      { name: 'first.txt', mimeType: 'text/plain', buffer: Buffer.from('one') },
      { name: 'second file.txt', mimeType: 'text/plain', buffer: Buffer.from('two') },
      { name: 'third.txt', mimeType: 'text/plain', buffer: Buffer.from('three') },
    ]);
    const sheet = page.getByRole('dialog', { name: 'Send 3 files' });
    await sheet.getByText('second file.txt').waitFor();
    // One can be taken out again before sending.
    await sheet.getByRole('button', { name: 'Remove third.txt' }).click();
    await page.getByRole('dialog', { name: 'Send 2 files' }).getByRole('button', { name: 'Upload and insert 2 paths' }).click();
    await page.getByRole('dialog').waitFor({ state: 'detached' });
    let m: RegExpMatchArray | undefined;
    for (let i = 0; i < 40 && !m; i++) {
      await sleep(100);
      const all = Buffer.from((await bytesSeen()).join(''), 'hex').toString('latin1');
      m = [...all.matchAll(/\x1b\[200~(.*?)\x1b\[201~/gs)].filter((x) => x[1].includes('first.txt')).pop();
    }
    assert.ok(m, 'the paths were inserted as one bracketed paste');
    // The pane runs a program, not an agent: the paths go as a shell's arguments.
    assert.match(m![1], /^'?\S*briardr-uploads\/[0-9a-f]{24}\/first\.txt'? '\S*briardr-uploads\/[0-9a-f]{24}\/second file\.txt'$/);
    await sleep(300);
    assert.ok(!(await bytesSeen()).join('').endsWith('0d'), 'Enter was not pressed');
  });

  test('something picked before a reconnect is never inserted after it', async () => {
    const r = await page.evaluate(() => {
      const ctl = (document.querySelector('.term-host') as any).briardrTerminal;
      return ctl.paste('stale-insert', true, ctl.generation.value - 1);
    });
    assert.equal(r, false);
    await page.getByText(`Not inserted: the connection to the ${host.noun} changed since you picked it.`).waitFor();
    await sleep(300);
    assert.ok(!Buffer.from((await bytesSeen()).join(''), 'hex').toString('latin1').includes('stale-insert'));
  });

  test('a vertical swipe sends one wheel event per row crossed, anchored at the start cell', async () => {
    const box = (await page.locator('.term-host').boundingBox())!;
    const wheel = await swipe(page, box.x + 60, box.y + 200, 5);
    assert.equal(wheel.length, 5, `one wheel-up per row crossed (${wheel.length})`);
    assert.equal(new Set(wheel).size, 1, 'all anchored at the cell where the gesture started');
  });

  test('only the keyboard key opens and closes the on-screen keyboard: a tap or a swipe on the terminal leaves it as it is', async () => {
    const typing = () => typingInTerminal(page);
    const tap = () => tapTerminal(page);
    const rows = () => page.evaluate(() => (document.querySelector('.term-host') as any).briardrTerminal.term.rows as number);
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    assert.ok(await tap(), 'a tap’s mousedown would move the focus');
    assert.ok(!(await typing()), 'a tap on the terminal opened the keyboard');
    const full = await rows();
    await page.getByRole('button', { name: 'Show keyboard' }).click();
    assert.ok(await typing(), 'the keyboard key didn’t put the focus in the terminal');
    await showKeyboard(page, 300);
    try {
      await waitUntil('the pane to take the rows above the keyboard', async () => (await rows()) < full);
      assert.ok(await tap(), 'a tap’s mousedown would take the focus from the terminal');
      assert.ok(await typing(), 'a tap on the terminal closed the keyboard');
      const box = (await page.locator('.term-host').boundingBox())!;
      const wheel = await swipe(page, box.x + 60, box.y + 10, 2);
      assert.equal(wheel.length, 2, `a swipe with the keyboard up scrolls (${wheel.length} wheel events)`);
      assert.ok(await typing(), 'a swipe closed the keyboard');
      await page.getByRole('button', { name: 'Hide keyboard' }).click();
      assert.ok(!(await typing()), 'the keyboard key didn’t take the focus from the terminal');
    } finally {
      await showKeyboard(page, 0);
      await waitUntil('the pane to take its full size back', async () => (await rows()) === full);
    }
  });

  test('a trackpad wheel over the terminal scrolls one row per row crossed and never sends arrow keys', async () => {
    const screen = page.locator('.term-screen .xterm-screen'); // xterm's own element, as a Mac trackpad hits it
    const box = (await screen.boundingBox())!;
    const cellH = await page.evaluate(() => (document.querySelector('.term-host') as any).briardrTerminal.cell().h);
    const at = { clientX: box.x + 60, clientY: box.y + 200 };
    const rows = 5;
    const before = (await bytesSeen()).join('');
    const total = (rows + 0.5) * cellH;
    for (let i = 0; i < 10; i++) await screen.dispatchEvent('wheel', { ...at, deltaY: -total / 10, deltaMode: 0 });
    await sleep(600);
    const added = Buffer.from((await bytesSeen()).join('').slice(before.length), 'hex').toString('latin1');
    const wheel = added.match(/\x1b\[<64;(\d+);(\d+)M/g) || [];
    assert.equal(wheel.length, rows, `one wheel-up per row crossed (${wheel.length})`);
    assert.ok(!/\x1b[[O][AB]/.test(added), 'no arrow keys');
  });
});

describe('ownership (two devices)', () => {
  test('a second device watches; Take Over needs confirmation; the first is told', async () => {
    const a = await device('iphone', 'phone-a');
    await openTarget(a.page);
    const b = await device('mac', 'mac-b');
    await b.page.goto(s.base + '/workspaces');
    await b.page.locator('.tree-streams .row-main', { hasText: 'ui target' }).click();
    await b.page.waitForSelector('[data-ownership=watching]');
    await b.page.locator('.watch-banner', { hasText: 'Another window or device is in control' }).waitFor();
    // Cancel first: nothing changes.
    await b.page.getByRole('button', { name: 'Take Over' }).click();
    await b.page.getByRole('button', { name: 'Cancel' }).click();
    await sleep(500);
    assert.equal(await a.page.locator('[data-ownership=controlling]').count(), 1);
    // Confirm: control moves, and the first device switches to watching with a notice.
    await b.page.getByRole('button', { name: 'Take Over' }).click();
    await b.page.getByRole('dialog').getByRole('button', { name: 'Take Over' }).click();
    await b.page.waitForSelector('[data-ownership=controlling]');
    await a.page.locator('.watch-banner', { hasText: 'Another window or device took control' }).waitFor();
    assert.equal(await a.page.locator('[data-ownership=watching]').count(), 1);
    await a.ctx.close();
    await b.ctx.close();
  });

  test('backgrounding releases control; returning resumes by itself, never taking over', async () => {
    // A closed connection's control takes a moment to get back to Herdr; a device asking for control
    // before that only watches. So each step waits until the server has given control back.
    const released = (what: string) => waitUntil(what, () => s.run.hub.controllers === 0);
    const a = await device('iphone', 'phone-bg');
    await openTarget(a.page);
    await a.page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await released('the backgrounded phone’s control to go back');
    // The pane is free: another device can take control without a takeover.
    const b = await device('mac', 'mac-free');
    await b.page.goto(s.base + '/workspaces');
    await b.page.locator('.tree-streams .row-main', { hasText: 'ui target' }).click();
    await b.page.waitForSelector('[data-ownership=controlling]');
    await b.ctx.close();
    await released('the closed Mac’s control to go back');
    await a.page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await a.page.waitForSelector('[data-ownership=controlling]');
    assert.equal(await a.page.getByText('Paused').count(), 0);
    // Background again; this time another device takes the pane meanwhile. Returning only watches.
    await a.page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await released('the backgrounded phone’s control to go back');
    const c = await device('mac', 'mac-holds');
    await c.page.goto(s.base + '/workspaces');
    await c.page.locator('.tree-streams .row-main', { hasText: 'ui target' }).click();
    await c.page.waitForSelector('[data-ownership=controlling]');
    await a.page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await a.page.waitForSelector('[data-ownership=watching]');
    assert.equal(await c.page.locator('[data-ownership=controlling]').count(), 1, 'no silent takeover');
    await c.ctx.close();
    await a.ctx.close();
  });

  test('after a relaunch, a restored stream attaches directly', async () => {
    const a = await device('iphone', 'phone-relaunch');
    await openTarget(a.page);
    await a.page.reload();
    await a.page.waitForSelector('[data-ownership=controlling]');
    assert.match(a.page.url(), /\/stream\//);
    assert.equal(await a.page.getByRole('button', { name: 'Resume' }).count(), 0);
    await a.ctx.close();
  });

  test('Hand back gives control back to Herdr and keeps watching', async () => {
    const a = await device('iphone', 'phone-hand-back');
    await openTarget(a.page);
    await a.page.getByRole('button', { name: 'Stream actions' }).click();
    await a.page.getByRole('menuitem', { name: /^Hand back to/ }).click();
    await a.page.waitForSelector('[data-ownership=watching]');
    await a.page.locator('.watch-banner', { hasText: 'Handed back to' }).waitFor();
    await waitUntil('control to go back', () => s.run.hub.controllers === 0);
    await a.ctx.close();
  });
});

describe('agents list, peek, banners and links', () => {
  test('Peek is read-only and never resizes the Mac’s pane', async () => {
    herdr('pane', 'report-agent', ws.pane, '--source', 'custom:briardr-ui', '--agent', 'claude', '--state', 'working');
    await sleep(500);
    const rowsBefore = herdr('pane', 'get', ws.pane).result.pane.scroll?.viewport_rows;
    const a = await device('iphone', 'phone-peek');
    // On a touch screen the row's "…" is out of sight but there for keyboards and VoiceOver.
    const more = a.page.locator('.stream-row', { hasText: 'ui target' }).getByRole('button', { name: /More actions/ });
    await more.focus();
    await a.page.keyboard.press('Enter');
    await a.page.getByRole('menuitem', { name: /Peek/ }).click();
    await a.page.getByText('Watching live · read-only').waitFor();
    assert.equal(herdr('pane', 'get', ws.pane).result.pane.scroll?.viewport_rows, rowsBefore);
    await a.page.getByRole('button', { name: 'Close' }).click();
    await a.ctx.close();
  });

  test('an agent’s row shows what its terminal title says it’s doing, and Jump finds it by that', async () => {
    await settleShell();
    holdTitle(ws.pane, 'Reviewing the parser');
    herdr('pane', 'report-agent', ws.pane, '--source', 'custom:briardr-ui', '--agent', 'claude', '--state', 'working');
    // The pane stays an agent's, as the tests after this one find it; only its title goes.
    onTestFinished(async () => {
      await settleShell();
      herdr('pane', 'run', ws.pane, "printf '\\033]0;\\007'");
    });
    const a = await device('iphone', 'phone-task');
    onTestFinished(() => a.ctx.close().catch(() => {}));
    const row = a.page.locator('.stream-row', { hasText: 'ui target' });
    await row.locator('.row-task', { hasText: 'Reviewing the parser' }).waitFor();
    // VoiceOver hears it with the rest of the row.
    await row.getByRole('button', { name: /ui target.*Reviewing the parser/ }).waitFor();
    await a.page.getByRole('button', { name: 'Jump to a stream' }).click();
    await a.page.getByLabel('Search streams').fill('parser');
    await a.page.locator('#jump-list .row-main', { hasText: 'ui target' }).locator('.row-task', { hasText: 'Reviewing the parser' }).waitFor();
  });

  test('a paste into Peek goes nowhere, not into the stream that’s open beside it', async () => {
    const a = await device('mac', 'mac-peek-paste');
    onTestFinished(() => a.ctx.close().catch(() => {}));
    const pastes: string[] = [];
    a.page.on('websocket', (sock) => sock.on('framesent', ({ payload }) => {
      if (typeof payload !== 'string') return;
      try { const m = JSON.parse(payload); if (m.t === 'input' && m.paste) pastes.push(m.paste.text); } catch {}
    }));
    await openTarget(a.page);
    // Beside an open stream, the sidebar picks the list next to it.
    await a.page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Workspaces' }).click();
    await a.page.locator('.list-pane').locator('.stream-row', { hasText: 'ui target' }).getByRole('button', { name: /More actions/ }).focus();
    await a.page.keyboard.press('Enter');
    await a.page.getByRole('menuitem', { name: /Peek/ }).click();
    await a.page.getByText('Watching live · read-only').waitFor();
    const paste = (terminal: string, text: string) =>
      a.page.locator(`${terminal} textarea`).evaluate((el, text) => {
        const dt = new DataTransfer();
        dt.setData('text/plain', text);
        el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      }, text);
    await paste('.peek-screen', 'into-peek');
    await a.page.getByRole('button', { name: 'Close' }).click();
    await paste('.term-screen', 'into-stream');
    await waitUntil('the paste into the open stream', () => pastes.includes('into-stream'));
    assert.deepEqual(pastes, ['into-stream'], 'what was pasted into Peek was not sent');
    herdr('pane', 'send-keys', ws.pane, 'ctrl+c'); // the pasted text leaves the shell's input line
  });

  test('files dropped on a terminal you control are offered for sending, an image as the PNG it becomes', async () => {
    // A 40 px PNG and a log, and with `huge` a file over the 100 MB limit, dropped on the page's terminal.
    const drop = (page: Page, huge = false) =>
      page.locator('.term-host').evaluate(async (host, huge) => {
        const c = document.createElement('canvas');
        c.width = c.height = 40;
        c.getContext('2d')!.fillRect(0, 0, 40, 40);
        const png: Blob = await new Promise((r) => c.toBlob((b) => r(b!), 'image/png'));
        const dt = new DataTransfer();
        dt.items.add(new File([png], 'shot.png', { type: 'image/png' }));
        dt.items.add(new File(['log line'], 'build.log', { type: 'text/plain' }));
        if (huge) dt.items.add(new File([new ArrayBuffer(100 * 1024 * 1024 + 1)], 'huge.bin'));
        const over = new DragEvent('dragover', { dataTransfer: dt, bubbles: true, cancelable: true });
        host.dispatchEvent(over);
        if (!over.defaultPrevented) throw new Error('the drop was not accepted');
        host.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
      }, huge);
    const a = await device('mac', 'mac-drop');
    onTestFinished(() => a.ctx.close().catch(() => {}));
    await openTarget(a.page);
    // A window that only watches gets nothing from a drop, not even an upload.
    const b = await device('mac', 'mac-drop-watching');
    onTestFinished(() => b.ctx.close().catch(() => {}));
    await b.page.goto(s.base + '/workspaces');
    await b.page.locator('.tree-streams .row-main', { hasText: 'ui target' }).click();
    await b.page.waitForSelector('[data-ownership=watching]');
    await drop(b.page);
    await b.page.getByText('Take control to send files.').waitFor();
    assert.equal(await b.page.getByRole('dialog').count(), 0, 'nothing is offered for sending');
    await b.ctx.close();

    await drop(a.page, true);
    const sheet = a.page.getByRole('dialog', { name: 'Send 3 files' });
    await sheet.getByText('shot.png').waitFor();
    await sheet.getByText('40 × 40 px PNG').waitFor();
    await sheet.getByText('build.log').waitFor();
    // A file over the limit holds the others back until it's removed.
    await sheet.getByText('over the 100 MB limit').waitFor();
    assert.ok(await sheet.getByRole('button', { name: 'Upload and insert 3 paths' }).isDisabled());
    await sheet.getByRole('button', { name: 'Remove huge.bin' }).click();
    assert.ok(await a.page.getByRole('dialog', { name: 'Send 2 files' }).getByRole('button', { name: 'Upload and insert 2 paths' }).isEnabled());
    assert.equal(await a.page.locator('.term-host.is-drop').count(), 0, 'the drop mark is gone');
  });

  test('files, links and text dropped where nothing takes them are refused, so the browser doesn’t open one in place of Briardr', async () => {
    // WebKit gives the page synthetic drag events as it would a drag from Finder or another app, but never
    // opens a file or link for them, so what's checked is what decides that: whether the page cancelled the
    // dragover and the drop. A listener on the element, where a plugin's would be, has each event first:
    // `first` says nothing had cancelled it yet.
    const drag = (target: Locator, what: 'image' | 'log' | 'text' | 'link') =>
      target.evaluate(async (el, what) => {
        const dt = new DataTransfer();
        if (what === 'text') dt.setData('text/plain', 'a few words');
        else if (what === 'link') {
          dt.setData('text/uri-list', 'https://example.com/guide');
          dt.setData('text/plain', 'https://example.com/guide');
        } else if (what === 'log') dt.items.add(new File(['log line'], 'build.log', { type: 'text/plain' }));
        else {
          const c = document.createElement('canvas');
          c.width = c.height = 40;
          c.getContext('2d')!.fillRect(0, 0, 40, 40);
          const png: Blob = await new Promise((r) => c.toBlob((b) => r(b!), 'image/png'));
          dt.items.add(new File([png], 'shot.png', { type: 'image/png' }));
        }
        let first = true;
        const look = (e: Event) => (first &&= !e.defaultPrevented);
        el.addEventListener('dragover', look);
        el.addEventListener('drop', look);
        const over = new DragEvent('dragover', { dataTransfer: dt, bubbles: true, cancelable: true });
        el.dispatchEvent(over);
        const drop = new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true });
        el.dispatchEvent(drop);
        el.removeEventListener('dragover', look);
        el.removeEventListener('drop', look);
        return { over: over.defaultPrevented, drop: drop.defaultPrevented, first };
      }, what);
    const refused = { over: true, drop: true, first: true };
    // A field you can type in takes text and links by itself.
    const typedIn = { over: false, drop: false, first: true };
    const a = await device('mac', 'mac-stray-drop');
    onTestFinished(() => a.ctx.close().catch(() => {}));
    await openTarget(a.page);
    assert.deepEqual(await drag(a.page.locator('.stream-head'), 'log'), refused, 'the stream’s header');
    assert.deepEqual(await drag(a.page.locator('.list-pane'), 'log'), refused, 'the list beside the stream');
    assert.deepEqual(await drag(a.page.locator('.stream-head'), 'link'), refused, 'a link');
    // The browser opens text that's a web address like a link, and the page can't read it before the drop.
    assert.deepEqual(await drag(a.page.locator('.stream-head'), 'text'), refused, 'text');
    assert.deepEqual(await drag(a.page.locator('.term-surface .term-screen'), 'link'), refused, 'a link on the terminal');
    // The terminal still takes files.
    assert.deepEqual(await drag(a.page.locator('.term-surface .term-screen'), 'log'), refused);
    await a.page.getByRole('dialog', { name: 'Send file' }).getByText('build.log').waitFor();
    await a.page.keyboard.press('Escape');
    await a.page.getByRole('dialog', { name: 'Send file' }).waitFor({ state: 'detached' });
    // Peek's terminal and the sheet's scrim around it.
    await a.page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Workspaces' }).click();
    await a.page.locator('.list-pane').locator('.stream-row', { hasText: 'ui target' }).getByRole('button', { name: /More actions/ }).focus();
    await a.page.keyboard.press('Enter');
    await a.page.getByRole('menuitem', { name: /Peek/ }).click();
    await a.page.getByText('Watching live · read-only').waitFor();
    assert.deepEqual(await drag(a.page.locator('.peek-screen'), 'log'), refused, 'Peek');
    assert.deepEqual(await drag(a.page.locator('.peek-screen'), 'link'), refused, 'a link on Peek');
    assert.deepEqual(await drag(a.page.locator('.scrim'), 'log'), refused, 'the scrim');
    await a.page.getByRole('button', { name: 'Close' }).click();
    // A note takes images; another file dropped on it is refused, and the note is left as it was. Text and
    // links drop into it as into any field.
    await a.page.getByRole('tab', { name: 'Notes' }).click();
    await a.page.getByRole('button', { name: 'New note' }).click();
    const area = a.page.getByLabel('Note for ui target');
    assert.deepEqual(await drag(area, 'link'), typedIn, 'a link on a note');
    assert.deepEqual(await drag(area, 'text'), typedIn, 'text on a note');
    assert.deepEqual(await drag(area, 'log'), refused);
    assert.equal(await area.inputValue(), '');
    assert.deepEqual(await drag(area, 'image'), refused);
    await a.page.waitForFunction(() => /^!\[shot\]\(note:[a-f0-9]{24}\.png\)/.test((document.querySelector('.notes-area') as HTMLTextAreaElement).value));
    await a.page.getByText(`Saved on the ${host.noun}`).waitFor();
    // The key bar shows on touch screens (this one watches the terminal the Mac controls).
    const b = await device('iphone', 'phone-stray-drop');
    onTestFinished(() => b.ctx.close().catch(() => {}));
    await b.page.goto(s.base + '/workspaces');
    await b.page.locator('.tree-streams .row-main', { hasText: 'ui target' }).click();
    assert.deepEqual(await drag(b.page.locator('.keybar'), 'log'), refused, 'the key bar');
    assert.deepEqual(await drag(b.page.locator('.keybar'), 'link'), refused, 'a link on the key bar');
    // Compose's field takes text and links, and refuses files.
    await b.page.getByRole('button', { name: 'Insert text, image or file' }).click();
    await b.page.getByRole('menuitem', { name: /Compose/ }).click();
    const message = b.page.getByLabel('Message for ui target');
    assert.deepEqual(await drag(message, 'link'), typedIn, 'a link on Compose');
    assert.deepEqual(await drag(message, 'text'), typedIn, 'text on Compose');
    assert.deepEqual(await drag(message, 'log'), refused, 'a file on Compose');
  });

  test('on a touch screen, swiping a row left shows Peek and More; a tap closes it again', async () => {
    const a = await device('iphone', 'phone-swipe');
    const row = a.page.locator('.stream-row', { hasText: 'ui target' });
    const box = (await row.boundingBox())!;
    const y = box.y + box.height / 2;
    const swipe = (x0: number, x1: number) =>
      row.locator('.row-main').evaluate((el, [x0, x1, y]) => {
        const at = (type: string, x: number) => el.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 7, pointerType: 'touch', clientX: x, clientY: y }));
        at('pointerdown', x0);
        for (let i = 1; i <= 6; i++) at('pointermove', x0 + ((x1 - x0) * i) / 6);
        at('pointerup', x1);
        el.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: x1, clientY: y }));
      }, [x0, x1, y] as const);
    await swipe(box.x + box.width - 20, box.x + box.width - 200);
    await row.getByRole('button', { name: 'Peek', exact: true }).waitFor();
    assert.equal(new URL(a.page.url()).pathname, '/agents', 'a swipe doesn’t open the stream');
    await row.locator('.row-main').click();
    await row.getByRole('button', { name: 'Peek', exact: true }).waitFor({ state: 'detached' });
    assert.equal(new URL(a.page.url()).pathname, '/agents', 'the tap closed the actions instead');
    await swipe(box.x + box.width - 20, box.x + box.width - 200);
    await row.getByRole('button', { name: 'Peek', exact: true }).click();
    await a.page.getByText('Watching live · read-only').waitFor();
    await a.ctx.close();
  });

  test('a stream that starts needing you shows an in-app banner when it isn’t on screen', async () => {
    const a = await device('iphone', 'phone-banner');
    await a.page.waitForSelector('.count-strip');
    herdr('pane', 'report-agent', ws.pane, '--source', 'custom:briardr-ui', '--agent', 'claude', '--state', 'blocked');
    await a.page.locator('.banner-attention', { hasText: 'ui target needs you' }).waitFor();
    await a.page.locator('.grp-attention .row-title', { hasText: 'ui target' }).waitFor();
    herdr('pane', 'release-agent', ws.pane, '--source', 'custom:briardr-ui', '--agent', 'claude');
    await a.ctx.close();
  });

  test('a banner that shows again stays its full time: the first one’s timer doesn’t take it down', async () => {
    const a = await device('iphone', 'phone-banner-again');
    onTestFinished(() => a.ctx.close().catch(() => {}));
    onTestFinished(() => void herdr('pane', 'release-agent', ws.pane, '--source', 'custom:briardr-ui', '--agent', 'claude'));
    // The agent's state changes as the page hears of them, with the time.
    const heard: { to: string; at: number }[] = [];
    a.page.on('websocket', (sock) => sock.on('framereceived', ({ payload }) => {
      if (typeof payload !== 'string' || !payload.includes('"transition"')) return;
      const m = JSON.parse(payload);
      if (m.t === 'transition' && m.streamId === ws.pane) heard.push({ to: m.to, at: Date.now() });
    }));
    await a.page.reload(); // a new live connection, which the listener above hears
    await a.page.waitForSelector('.count-strip');
    const report = (state: string) => herdr('pane', 'report-agent', ws.pane, '--source', 'custom:briardr-ui', '--agent', 'claude', '--state', state);
    const banner = a.page.locator('.banner-attention', { hasText: 'ui target needs you' });
    report('blocked');
    await banner.waitFor();
    await sleep(2000);
    report('working');
    await waitUntil('the agent to work again', () => heard.at(-1)?.to === 'working');
    report('blocked');
    await waitUntil('the agent to need you again', () => heard.at(-1)?.to === 'blocked');
    await banner.waitFor({ state: 'detached' });
    const shown = Date.now() - heard.at(-1)!.at;
    assert.ok(shown > 5000, `the second banner stayed ${shown} ms of its 6 seconds`);
  });

  test('OSC 8 hyperlinks keep their real destination; soft-wrapped URLs are joined; text in a link’s place isn’t one', async () => {
    const opened: string[] = [];
    const a = await device('mac', 'mac-osc8');
    onTestFinished(() => a.ctx.close().catch(() => {}));
    await a.page.exposeFunction('__briardrOpened', (u: string) => opened.push(u));
    await a.page.addInitScript(() => {
      window.open = ((u: string) => ((window as any).__briardrOpened(String(u)), null)) as any;
    });
    await a.page.reload();
    await a.page.waitForSelector('.count-strip');
    await openTarget(a.page);
    await a.page.evaluate(() => (window.open = ((u: string) => ((window as any).__briardrOpened(String(u)), null)) as any));
    const long = 'https://example.com/' + 'x'.repeat(150) + '/end';
    herdr('pane', 'run', ws.pane, `clear; printf '\\e]8;;https://real.example.org/target\\e\\\\click-here\\e]8;;\\e\\\\\\n'; echo ${long}`);
    // The command's own line is gone once the output shows (it clears the screen first).
    const p1 = await cellOf(a.page, 'click-here');
    await a.page.mouse.move(p1.x, p1.y);
    await sleep(200);
    await a.page.mouse.click(p1.x, p1.y);
    await sleep(400);
    assert.deepEqual(opened, ['https://real.example.org/target'], 'opened the hyperlink’s real destination');
    // A drag within it selects its text instead.
    await a.page.mouse.down();
    await a.page.mouse.move(p1.x + 30, p1.y, { steps: 4 });
    await a.page.mouse.up();
    await sleep(200);
    assert.equal(opened.length, 1, 'selecting text in a link opened it');
    // Click on the wrapped continuation of the long URL: the whole URL opens.
    const p2 = await cellOf(a.page, 'xxxx/end');
    await a.page.mouse.move(p2.x, p2.y);
    await sleep(200);
    await a.page.mouse.click(p2.x, p2.y);
    await sleep(400);
    assert.equal(opened[1], long);
    // Text that takes the link's place isn't a link (xterm keeps the old link data in the line).
    herdr('pane', 'run', ws.pane, 'clear; echo plain words');
    const p3 = await cellOf(a.page, 'plain');
    await a.page.mouse.click(p3.x, p3.y, { button: 'right' });
    await a.page.getByRole('menuitem', { name: 'Select Text…' }).waitFor();
    assert.equal(await a.page.getByRole('menuitem', { name: 'Open Link' }).count(), 0);
    await a.page.keyboard.press('Escape');
  });

  test('a mouse click and drag reach a program that asked for the mouse; Shift keeps them from it', async () => {
    await settleShell();
    const a = await device('mac', 'mac-mouse');
    onTestFinished(async () => {
      await stopEcho();
      await a.ctx.close().catch(() => {});
    });
    await openTarget(a.page);
    await startEcho();
    const p = await cellOf(a.page, `READY ${echoes}`, 0);
    const { col, row } = await a.page.evaluate(([x, y]) => (document.querySelector('.term-host') as any).briardrTerminal.cellAt(x, y), [p.x, p.y]);
    const sgr = (end: string, c = col, r = row) => Buffer.from(`\x1b[<0;${c + 1};${r + 1}${end}`).toString('hex');

    await a.page.mouse.move(p.x, p.y);
    await a.page.mouse.down();
    await a.page.mouse.up();
    const seen = async () => (await bytesSeen()).join('');
    await waitUntil('the click to reach the program', async () => (await seen()).includes(sgr('m')));
    assert.equal(await seen(), sgr('M') + sgr('m'), 'one press and one release at the clicked cell');

    await a.page.keyboard.down('Shift');
    await a.page.mouse.down();
    await a.page.mouse.up();
    await a.page.keyboard.up('Shift');
    await sleep(400);
    assert.equal(await seen(), sgr('M') + sgr('m'), 'a Shift-click stays in the terminal');

    // The right button opens the menu instead, as in Herdr.
    await a.page.mouse.click(p.x, p.y, { button: 'right' });
    await a.page.getByRole('menuitem', { name: 'Copy Line' }).waitFor();
    await a.page.keyboard.press('Escape');
    await sleep(300);
    assert.equal(await seen(), sgr('M') + sgr('m'), 'the right button isn’t sent');
  });

  test('dragging over text in a shell selects it and copies it on release', async () => {
    await settleShell();
    const a = await device('mac', 'mac-copy');
    onTestFinished(() => a.ctx.close().catch(() => {}));
    await a.page.addInitScript(() => {
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (t: string) => void ((window as any).copied = t) } });
    });
    await openTarget(a.page);
    herdr('pane', 'run', ws.pane, 'clear; echo alpha bravo charlie');
    const from = await cellOf(a.page, 'bravo', 0);
    const to = await cellOf(a.page, 'bravo', 5);
    await sleep(500); // the prompt after it
    const before = await paneText('recent', 5);
    await a.page.mouse.move(from.x, from.y);
    await a.page.mouse.down();
    await a.page.mouse.move(to.x, to.y, { steps: 4 });
    await a.page.mouse.up();
    await a.page.getByText('Copied').waitFor();
    assert.equal(await a.page.evaluate(() => (window as any).copied), 'bravo');
    assert.equal(await paneText('recent', 5), before, 'nothing reached the shell');
    // A plain click clears the selection and doesn't copy again.
    await a.page.evaluate(() => delete (window as any).copied);
    await a.page.mouse.click(from.x, from.y);
    await sleep(200);
    assert.equal(await a.page.evaluate(() => (window as any).copied), undefined);
  });

  test('files the terminal names open in Files at their line, with a click, a tap or from their menu', async () => {
    await settleShell();
    fs.mkdirSync(path.join(ws.dir, 'lib'), { recursive: true });
    fs.writeFileSync(path.join(ws.dir, 'lib', 'named.ts'), Array.from({ length: 80 }, (_, i) => `const n${i + 1} = ${i + 1};\n`).join(''));
    const a = await device('mac', 'mac-files');
    onTestFinished(() => a.ctx.close().catch(() => {}));
    await openTarget(a.page);
    const show = (page: Page, text: string) => (herdr('pane', 'run', ws.pane, `clear; echo '${text}'`), cellOf(page, text));
    const line = (page: Page, n: number) => page.locator('.fv-sel-label', { hasText: `Line ${n}` }).waitFor();
    const terminal = (page: Page) => page.getByRole('tab', { name: 'Terminal' }).click();

    let pt = await show(a.page, 'lib/named.ts:60:3 and/or');
    await a.page.mouse.move(pt.x, pt.y);
    await a.page.locator('.xterm-cursor-pointer').waitFor(); // underlined once the host has said it's a file
    await a.page.mouse.click(pt.x, pt.y);
    await a.page.getByRole('tab', { name: 'Files', selected: true }).waitFor();
    await line(a.page, 60);
    await a.page.locator('.ft-row', { hasText: 'named.ts' }).waitFor(); // its folder is open in the tree
    await terminal(a.page);

    // A hyperlink to a file, as agents print them; one outside the folder says so.
    const link = async (target: string) => {
      herdr('pane', 'run', ws.pane, `clear; printf '\\e]8;;file://${target}\\e\\\\the-file\\e]8;;\\e\\\\\\n'`);
      const p = await cellOf(a.page, 'the-file');
      await a.page.mouse.move(p.x + 60, p.y + 60);
      await a.page.mouse.move(p.x, p.y, { steps: 5 }); // xterm looks for links when the cell changes
      await sleep(200);
      await a.page.mouse.click(p.x, p.y);
    };
    await link('/etc/hosts');
    await a.page.getByText('That file isn’t in this stream’s folder.').waitFor();
    await link(`${path.join(ws.dir, 'lib', 'named.ts')}#L42`);
    await line(a.page, 42);
    await a.ctx.close();

    const phone = await device('iphone', 'phone-files');
    onTestFinished(() => phone.ctx.close().catch(() => {}));
    await openTarget(phone.page);
    const xterm = phone.page.locator('.term-screen .xterm-screen');
    const finger = (at: { x: number; y: number }) => ({ pointerId: 6, clientX: at.x, clientY: at.y, pointerType: 'touch', isPrimary: true });
    pt = await show(phone.page, 'lib/named.ts:33');
    await xterm.dispatchEvent('pointerdown', finger(pt));
    await xterm.dispatchEvent('pointerup', finger(pt));
    await line(phone.page, 33);
    await terminal(phone.page);
    pt = await cellOf(phone.page, 'lib/named.ts:33');
    await xterm.dispatchEvent('pointerdown', finger(pt));
    await phone.page.getByRole('menuitem', { name: 'Copy Path' }).waitFor();
    await xterm.dispatchEvent('pointerup', finger(pt));
    await phone.page.getByRole('menuitem', { name: 'Select Text' }).click();
    assert.equal(await phone.page.evaluate(() => (document.querySelector('.term-host') as any).briardrTerminal.term.getSelection()), 'lib/named.ts:33');
    // A folder opens in the tree. The first tap ends the selection.
    await xterm.dispatchEvent('pointerdown', finger(pt));
    await xterm.dispatchEvent('pointerup', finger(pt));
    pt = await show(phone.page, './lib/');
    await xterm.dispatchEvent('pointerdown', finger(pt));
    await xterm.dispatchEvent('pointerup', finger(pt));
    await phone.page.locator('.ft-row', { hasText: 'named.ts' }).waitFor();
  });

  test('with a finger, a hold selects the word in place; dragging and its handles change it, output waits, and Copy copies it', async () => {
    await settleShell();
    const a = await device('iphone', 'phone-select');
    onTestFinished(() => a.ctx.close().catch(() => {}));
    await a.page.addInitScript(() => {
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (t: string) => void ((window as any).copied = t) } });
    });
    await openTarget(a.page);
    herdr('pane', 'run', ws.pane, 'clear; echo alpha bravo charlie; echo delta echo-two');
    const bravo = await cellOf(a.page, 'alpha bravo', 8);
    const charlie = await cellOf(a.page, 'charlie', 3);
    await sleep(500); // the prompt after it
    const xterm = a.page.locator('.term-screen .xterm-screen');
    const finger = (at: { x: number; y: number }) => ({ pointerId: 5, clientX: at.x, clientY: at.y, pointerType: 'touch', isPrimary: true });
    const selected = () => a.page.evaluate(() => (document.querySelector('.term-host') as any).briardrTerminal.term.getSelection() as string);
    const bubble = a.page.getByRole('toolbar', { name: 'Selected text' });

    await xterm.dispatchEvent('pointerdown', finger(bravo));
    await waitUntil('the hold to select the word', async () => (await selected()) === 'bravo');
    assert.equal(await bubble.count(), 0, 'the bubble makes way for the finger');
    await xterm.dispatchEvent('pointermove', finger(charlie));
    assert.equal(await selected(), 'bravo charlie', 'dragging on takes in whole words');
    await xterm.dispatchEvent('pointerup', finger(charlie));
    await bubble.waitFor();

    // The last end's handle, dragged five characters to the left; then past the first end.
    const { w } = await a.page.evaluate(() => (document.querySelector('.term-host') as any).briardrTerminal.cell());
    const dragHandle = async (cells: number) => {
      const box = (await a.page.locator('.sel-handle.is-last').boundingBox())!;
      const from = { x: box.x + 1, y: box.y + box.height + 6 };
      const to = { x: from.x + cells * w, y: from.y };
      await a.page.locator('.sel-handle.is-last').dispatchEvent('pointerdown', finger(from));
      await xterm.dispatchEvent('pointermove', finger(to));
      await xterm.dispatchEvent('pointerup', finger(to));
    };
    await dragHandle(-5);
    assert.equal(await selected(), 'bravo ch');
    await dragHandle(-14);
    assert.equal(await selected(), 'alpha ', 'past the other end, they change places');

    // What the program prints meanwhile shows once the selection is gone.
    herdr('pane', 'run', ws.pane, 'clear; echo later');
    await a.page.getByText('Paused while you select').waitFor();
    await a.page.getByRole('button', { name: 'Select line' }).click();
    assert.equal(await selected(), 'alpha bravo charlie');
    await bubble.getByRole('button', { name: 'Copy' }).click();
    assert.equal(await a.page.evaluate(() => (window as any).copied), 'alpha bravo charlie');
    await a.page.getByText('Copied').waitFor();
    assert.equal(await bubble.count(), 0);
    const later = await cellOf(a.page, 'later');

    // A tap ends a selection, and a double tap makes one.
    const tap = async () => {
      await xterm.dispatchEvent('pointerdown', finger(later));
      await xterm.dispatchEvent('pointerup', finger(later));
    };
    await tap();
    assert.equal(await selected(), '');
    await tap();
    assert.equal(await selected(), 'later');
    await bubble.waitFor();
    await tap();
    assert.equal(await selected(), '');
    assert.equal(await bubble.count(), 0);

    // The sheet has the screen's text for the device's own tools.
    await sleep(400);
    await tap();
    await tap();
    await bubble.getByRole('button', { name: 'As text…' }).click();
    const text = await a.page.getByLabel('Screen text').inputValue();
    assert.match(text, /^later$/m);
  });

  test('Select Text opens a frozen copy with the touched word selected, and sends nothing', async () => {
    await settleShell();
    const a = await device('mac', 'mac-select');
    onTestFinished(() => a.ctx.close().catch(() => {}));
    await openTarget(a.page);
    herdr('pane', 'run', ws.pane, 'clear; echo alpha bravo charlie');
    const pt = await cellOf(a.page, 'bravo');
    await sleep(500); // the prompt after it
    const before = await paneText('recent', 5);
    await a.page.mouse.click(pt.x, pt.y, { button: 'right' });
    await a.page.getByRole('menuitem', { name: 'Select Text…' }).click();
    const area = a.page.getByLabel('Screen text');
    await area.waitFor();
    await a.page.waitForFunction(() => {
      const t = document.querySelector('.select-area') as HTMLTextAreaElement | null;
      return !!t && t.value.length > 0 && t.selectionEnd > t.selectionStart;
    }, undefined, { timeout: 3000 }).catch(() => {});
    const st = await area.evaluate((t: HTMLTextAreaElement) => ({ sel: t.value.slice(t.selectionStart, t.selectionEnd), start: t.selectionStart, end: t.selectionEnd, text: t.value.slice(0, 80) }));
    assert.equal(st.sel, 'bravo', JSON.stringify({ ...st, pt }));
    await a.page.getByRole('button', { name: 'Done', exact: true }).click();
    assert.equal(await paneText('recent', 5), before, 'nothing was sent to the terminal');
    await a.ctx.close();
  });

  test('preview zoom scales the page on iPhone, preserves state, and resets', async () => {
    // Says it's HTML, like a real dev server: WebKit on Linux shows a page that starts with <meta> as text.
    const dev = http.createServer((_req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end('<meta name="viewport" content="width=device-width, initial-scale=1"><button style="width:100px;height:40px" onclick="this.textContent=\'Clicked\'">Try me</button>'));
    await new Promise<void>((r) => dev.listen(0, '127.0.0.1', () => r()));
    onTestFinished(() => {
      dev.closeAllConnections();
      dev.close();
    });
    const a = await device('iphone', 'preview-zoom');
    onTestFinished(() => a.ctx.close().catch(() => {}));
    await openTarget(a.page);
    await a.page.getByRole('tab', { name: 'Preview', exact: true }).click();
    const zoom = a.page.getByRole('group', { name: 'Preview zoom' });
    assert.equal(await zoom.count(), 0, 'zoom controls appear after opening');
    await a.page.getByRole('textbox', { name: 'Port', exact: true }).fill(String((dev.address() as any).port));
    await a.page.getByRole('button', { name: 'Open', exact: true }).click();
    const content = a.page.frameLocator('.preview-frame').getByRole('button');
    await content.click();
    const original = (await content.boundingBox())!;
    const zoomOut = zoom.getByRole('button', { name: 'Zoom out preview' });
    const zoomIn = zoom.getByRole('button', { name: 'Zoom in preview' });
    const reset = zoom.getByRole('button', { name: 'Reset preview zoom to 100%' });
    await zoomOut.click();
    assert.equal(await reset.textContent(), '75%');
    assert.ok(Math.abs((await content.boundingBox())!.width - original.width * 0.75) < 1, 'preview content shrinks');
    await zoomOut.click();
    assert.equal(await zoomOut.isDisabled(), true, 'minimum zoom is 50%');
    await reset.click();
    await zoomIn.click();
    assert.equal(await reset.textContent(), '125%');
    assert.ok(Math.abs((await content.boundingBox())!.width - original.width * 1.25) < 1, 'preview content grows');
    await a.page.screenshot({ path: 'test-results/preview-zoom-iphone.png' });
    for (let i = 0; i < 3; i++) await zoomIn.click();
    assert.equal(await zoomIn.isDisabled(), true, 'maximum zoom is 200%');
    const viewport = (await a.page.locator('.preview-viewport').boundingBox())!;
    const frame = (await a.page.locator('.preview-frame').boundingBox())!;
    assert.ok(Math.abs(frame.width - viewport.width) < 1 && Math.abs(frame.height - viewport.height) < 1, 'scaled frame fills the available space');
    assert.equal(await content.textContent(), 'Clicked', 'zoom keeps page state');
    await reset.click();
    assert.equal(await reset.textContent(), '100%');
    assert.ok(Math.abs((await content.boundingBox())!.width - original.width) < 1, 'reset restores original size');
    const controls = (await a.page.locator('.preview-tools').boundingBox())!;
    assert.ok(controls.x >= 0 && controls.x + controls.width <= a.page.viewportSize()!.width, 'controls fit the phone');
    await a.page.getByRole('button', { name: 'Close preview', exact: true }).click();
    await zoom.waitFor({ state: 'detached' });
  });

  test('tapping a localhost link opens it in Preview, keeping path and query', async () => {
    const dev = http.createServer((req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end(`<h1>dev ${req.url}</h1>`));
    await new Promise<void>((r) => dev.listen(0, '127.0.0.1', () => r()));
    onTestFinished(() => {
      dev.closeAllConnections();
      dev.close();
    });
    const port = (dev.address() as any).port;
    const a = await device('mac', 'mac-link');
    onTestFinished(() => a.ctx.close().catch(() => {}));
    await openTarget(a.page);
    herdr('pane', 'run', ws.pane, `clear; echo http://localhost:${port}/hello?x=1`);
    const pt = await cellOf(a.page, `localhost:${port}`, 4);
    await a.page.mouse.move(pt.x, pt.y);
    await sleep(300);
    await a.page.mouse.click(pt.x, pt.y);
    await a.page.waitForURL(/\/preview$/, { timeout: 8000 }).catch(async (e) => {
      await a.page.screenshot({ path: 'test-results/link-failure.png' });
      throw e;
    });
    const frame = a.page.frameLocator('.preview-frame');
    await frame.getByText('dev /hello?x=1').waitFor();
    await a.ctx.close();
    dev.close();
  });
});

describe('several windows on a Mac', () => {
  test('a stream opens in a new window, which takes control there; a window on the same stream watches', async () => {
    const a = await device('mac', 'mac-windows');
    await a.page.goto(s.base + '/workspaces');
    const row = a.page.locator('.tree-streams .stream-row', { hasText: 'ui target' });
    await row.getByRole('button', { name: /More actions/ }).click();
    const [second] = await Promise.all([a.ctx.waitForEvent('page'), a.page.getByRole('menuitem', { name: 'Open in New Window' }).click()]);
    await second.waitForSelector('[data-ownership=controlling]');
    await waitUntil('the title to name the stream', async () => (await second.title()) === 'ui target – Briardr');
    assert.equal(await a.page.title(), 'Briardr');

    // The first window opens the same stream: nothing is taken from the second.
    await row.locator('.row-main').click();
    await a.page.waitForSelector('[data-ownership=watching]');
    await a.page.locator('.watch-banner', { hasText: 'Another window or device is in control' }).waitFor();
    assert.equal(await second.locator('[data-ownership=controlling]').count(), 1);

    // ⌥⌘N opens another window, on Agents.
    const [third] = await Promise.all([a.ctx.waitForEvent('page'), a.page.keyboard.press('Alt+Meta+n')]);
    await third.waitForSelector('.count-strip');
    assert.ok(new URL(third.url()).pathname === '/agents');
    await a.ctx.close();
  });

  test('a window opened at the start page leaves a stream in use to the window using it', async () => {
    const a = await device('mac', 'mac-restore');
    await openTarget(a.page);
    const b = await a.ctx.newPage();
    await b.goto(s.base + '/');
    await b.waitForSelector('.count-strip');
    assert.equal(new URL(b.url()).pathname, '/agents');
    assert.equal(await a.page.locator('[data-ownership=controlling]').count(), 1);
    await b.close();
    // With that window gone, the start page restores the stream again.
    const streamPath = new URL(a.page.url()).pathname;
    await a.page.close();
    const c = await a.ctx.newPage();
    await c.goto(s.base + '/');
    await c.waitForSelector('[data-ownership]');
    assert.equal(new URL(c.url()).pathname, streamPath);
    await a.ctx.close();
  });

  test('what one window stores reaches the others, so they don’t overwrite it', async () => {
    const a = await device('mac', 'mac-sync');
    await a.page.goto(s.base + '/workspaces');
    const b = await a.ctx.newPage();
    await b.goto(s.base + '/workspaces');
    const item = (p: Page) => p.locator('.tree-ws').filter({ has: p.locator('.tree-toggle', { hasText: 'briardr-ui' }) });
    await item(a.page).locator('.tree-row.lvl-0 .tree-toggle').click();
    assert.equal(await item(a.page).getAttribute('aria-expanded'), 'false');
    await waitUntil('the other window to follow', async () => (await item(b).getAttribute('aria-expanded')) === 'false');
    // A change in the other window builds on it instead of restoring the older state.
    await item(b).locator('.tree-row.lvl-0 .tree-toggle').click();
    await waitUntil('the first window to follow', async () => (await item(a.page).getAttribute('aria-expanded')) === 'true');
    await a.ctx.close();
  });
});

describe('workspaces and menus', () => {
  test('a workspace, its project and a stream are renamed from their menus', async () => {
    const t = testPane('rename me');
    onTestFinished(() => closeWorkspace(t.workspace));
    herdr('pane', 'rename', t.pane, 'rename-stream');
    await s.run.herdr.refresh();
    const a = await device('mac', 'mac-rename');
    onTestFinished(() => a.ctx.close().catch(() => {}));
    await a.page.goto(s.base + '/workspaces');
    const rename = async (actions: string, title: string, name: string, within: Page | Locator = a.page) => {
      await within.getByRole('button', { name: actions, exact: true }).click();
      await a.page.getByRole('menuitem', { name: 'Rename' }).click();
      const sheet = a.page.getByRole('dialog', { name: title });
      await sheet.getByLabel('Name').fill(name);
      await sheet.getByRole('button', { name: 'Save' }).click();
      await sheet.waitFor({ state: 'detached' });
    };
    await rename('Actions for rename me', 'Rename workspace', 'renamed ws');
    await a.page.locator('.tree-title', { hasText: 'renamed ws' }).waitFor();
    assert.equal(herdr('workspace', 'get', t.workspace).result.workspace.label, 'renamed ws');

    const tab = herdr('pane', 'get', t.pane).result.pane.tab_id;
    const projectName = herdr('tab', 'get', tab).result.tab.label;
    await rename(`Actions for ${projectName}`, 'Rename project', 'renamed project', a.page.locator('.tree-ws', { hasText: 'renamed ws' }));
    await a.page.locator('.tree-title', { hasText: 'renamed project' }).waitFor();
    assert.equal(herdr('tab', 'get', tab).result.tab.label, 'renamed project');

    await rename('More actions for rename-stream', 'Rename stream', 'renamed stream');
    await a.page.locator('.row-title', { hasText: 'renamed stream' }).waitFor();
  });

  test.skipIf(!standInAgents)('a new stream starts any agent Herdr starts; Claude’s prompt starts it with Enter', async () => {
    const t = testPane('new agent');
    onTestFinished(() => closeWorkspace(t.workspace));
    await s.run.herdr.refresh();
    const projectName = herdr('tab', 'get', herdr('pane', 'get', t.pane).result.pane.tab_id).result.tab.label;
    const a = await device('iphone', 'phone-new-stream');
    onTestFinished(() => a.ctx.close().catch(() => {}));
    await a.page.goto(s.base + '/workspaces');
    await a.page.locator('.tree-ws', { hasText: 'new agent' }).getByRole('button', { name: `Actions for ${projectName}`, exact: true }).click();
    await a.page.getByRole('menuitem', { name: 'New stream' }).click();
    const sheet = a.page.getByRole('dialog', { name: `New stream in ${projectName}` });
    const run = sheet.getByRole('group', { name: 'Run' });
    await run.getByText('Other', { exact: true }).click();
    assert.ok(await run.evaluate((el) => el.scrollWidth <= el.clientWidth), 'Shell, Claude, Codex and Other fit a phone');
    // Herdr's other agents are in a list, and start without a prompt.
    const agent = sheet.getByLabel('Agent');
    assert.ok((await agent.locator('option').allTextContents()).includes('Gemini'));
    await agent.selectOption('gemini');
    assert.equal(await sheet.getByLabel(/^Prompt/).count(), 0);

    await run.getByText('Claude', { exact: true }).click();
    const prompt = sheet.getByLabel(/^Prompt/);
    const text = `fix the "login" bug, it's in $HOME`;
    await prompt.fill(text.replace(', ', ',\n'));
    assert.equal(await prompt.inputValue(), text, 'one line');
    await prompt.press('Enter');
    await sheet.waitFor({ state: 'detached' });
    const args = path.join(t.dir, '.agent-args');
    await waitUntil('the agent', () => fs.existsSync(args));
    assert.deepEqual(fs.readFileSync(args, 'utf8').split('\n').slice(0, -1), ['--', text]);
  });

  test('closing asks first, says what closes with it, and leaves a stream that closed while open', async () => {
    const t = testPane('close me');
    onTestFinished(() => closeWorkspace(t.workspace));
    herdr('pane', 'rename', t.pane, 'close-first');
    const second = herdr('pane', 'split', t.pane, '--direction', 'right', '--no-focus').result.pane.pane_id;
    herdr('pane', 'rename', second, 'close-second');
    await s.run.herdr.refresh();
    const a = await device('mac', 'mac-close');
    onTestFinished(() => a.ctx.close().catch(() => {}));
    await a.page.goto(s.base + '/workspaces');
    const row = a.page.locator('.tree-streams .stream-row', { hasText: 'close-second' });

    // Cancelling changes nothing.
    await row.getByRole('button', { name: /More actions/ }).click();
    await a.page.getByRole('menuitem', { name: 'Close stream' }).click();
    const dialog = a.page.getByRole('dialog', { name: 'Close stream “close-second”?' });
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await dialog.waitFor({ state: 'detached' });
    assert.equal(herdr('pane', 'get', second).result.pane.pane_id, second);

    // Closing the stream that's open from its own menu leaves it.
    await row.locator('.row-main').click();
    await a.page.waitForSelector('[data-ownership=controlling]');
    await a.page.getByRole('button', { name: 'Stream actions' }).click();
    await a.page.getByRole('menuitem', { name: 'Close stream' }).click();
    await dialog.locator('.btn-danger').click();
    await a.page.waitForURL((u) => !u.pathname.startsWith('/stream/'));
    await a.page.getByRole('button', { name: 'Workspaces', exact: true }).click();
    await a.page.locator('.tree-streams .stream-row', { hasText: 'close-first' }).waitFor();
    await row.waitFor({ state: 'detached' }); // the live update follows the response

    // The last stream takes its workspace along in Herdr, and the sheet says so.
    await a.page.locator('.tree-streams .stream-row', { hasText: 'close-first' }).getByRole('button', { name: /More actions/ }).click();
    await a.page.getByRole('menuitem', { name: 'Close stream' }).click();
    const last = a.page.getByRole('dialog', { name: 'Close stream “close-first”?' });
    await last.getByText('Workspace “close me” closes with it.').waitFor();
    await last.getByRole('button', { name: 'Cancel' }).click();
    await last.waitFor({ state: 'detached' });

    // A workspace says how much it stops, and closes everything in it.
    await a.page.getByRole('button', { name: 'Actions for close me', exact: true }).click();
    await a.page.getByRole('menuitem', { name: 'Close workspace' }).click();
    const ws2 = a.page.getByRole('dialog', { name: 'Close workspace “close me”?' });
    await ws2.getByText('1 stream and everything').waitFor();
    await ws2.locator('.btn-danger').click();
    await a.page.locator('.tree-title', { hasText: 'close me' }).waitFor({ state: 'detached' });
    assert.equal(await a.page.locator('.tree-streams .stream-row', { hasText: 'close-first' }).count(), 0);
  });

  test('a workspace expanded by default collapses with one click', async () => {
    const a = await device('mac', 'mac-tree');
    await a.page.goto(s.base + '/workspaces');
    // The test workspace; a handle, because its stream row (what finds it) goes away when collapsed.
    const item = (await a.page.locator('.tree-ws').filter({ has: a.page.locator('.tree-streams .row-main', { hasText: 'ui target' }) }).elementHandle())!;
    const toggle = (await item.$('.tree-toggle'))!;
    assert.equal(await item.getAttribute('aria-expanded'), 'true');
    await toggle.click();
    assert.equal(await item.getAttribute('aria-expanded'), 'false');
    await toggle.click();
    assert.equal(await item.getAttribute('aria-expanded'), 'true');
    await a.ctx.close();
  });

  test('a menu takes keyboard focus: arrow keys move through it, Escape closes it', async () => {
    const a = await device('mac', 'mac-menu');
    await a.page.goto(s.base + '/workspaces');
    await a.page.locator('.tree-streams .stream-row', { hasText: 'ui target' }).getByRole('button', { name: /More actions/ }).click();
    const menu = a.page.getByRole('menu');
    const items = await menu.locator('[role=menuitem]:not([disabled])').allTextContents();
    assert.ok(items.length > 1);
    const focused = () => a.page.evaluate(() => (document.activeElement?.getAttribute('role') === 'menuitem' ? document.activeElement.textContent : null));
    await a.page.waitForFunction(() => document.activeElement?.getAttribute('role') === 'menuitem');
    assert.equal(await focused(), items[0]);
    await a.page.keyboard.press('ArrowDown');
    assert.equal(await focused(), items[1]);
    await a.page.keyboard.press('ArrowUp');
    await a.page.keyboard.press('ArrowUp');
    assert.equal(await focused(), items.at(-1));
    await a.page.keyboard.press('Escape');
    await menu.waitFor({ state: 'detached' });
    await a.ctx.close();
  });

  test('⇧⌘↩ shows a stream full screen, without the sidebar and list beside it, until pressed again or the stream is left', async () => {
    const a = await device('mac', 'mac-full');
    await openTarget(a.page);
    const full = () => a.page.evaluate(() => ['.sidebar', '.list-pane', '.stream-head', '[role=tablist]'].map((q) => !!document.querySelector(q)));
    assert.deepEqual(await full(), [true, true, true, true]);
    await a.page.keyboard.press('Shift+Meta+Enter');
    await a.page.getByRole('button', { name: 'Exit full screen' }).waitFor();
    assert.deepEqual(await full(), [false, false, false, false]);
    // The tools are still a shortcut away, and stay full screen.
    await a.page.keyboard.press('Meta+2');
    await a.page.waitForURL(/\/stream\/[^/]+\/[^/]+$/);
    assert.deepEqual(await full(), [false, false, false, false]);
    await a.page.keyboard.press('Shift+Meta+Enter');
    await a.page.locator('.stream-head').waitFor();
    assert.deepEqual(await full(), [true, true, true, true]);
    // Leaving the stream ends full screen.
    await a.page.keyboard.press('Shift+Meta+Enter');
    await a.page.getByRole('button', { name: 'Exit full screen' }).waitFor();
    await a.page.goBack();
    await a.page.locator('.sidebar').waitFor();
    await openTarget(a.page);
    assert.deepEqual(await full(), [true, true, true, true]);
    await a.ctx.close();
  });

  test('the sidebar collapses to its icons and the list hides, the terminal takes the room, and both are remembered', async () => {
    const a = await device('mac', 'mac-collapse');
    await openTarget(a.page);
    const cols = () => a.page.evaluate(() => (document.querySelector('.term-host') as any).briardrTerminal.term.cols);
    const grew = async (than: number) => waitUntil('the terminal to take the room', async () => (await cols()) > than);
    const sidebar = a.page.locator('.sidebar');
    const list = a.page.locator('.list-pane');

    const start = await cols();
    const wide = (await sidebar.boundingBox())!.width;
    await a.page.getByRole('button', { name: 'Collapse sidebar' }).click();
    assert.ok((await sidebar.boundingBox())!.width < wide / 2, 'the sidebar is narrow');
    await grew(start);
    // Its places still work, by name.
    const agents = a.page.getByRole('button', { name: 'Agents', exact: true });
    await a.page.getByRole('button', { name: 'Workspaces', exact: true }).click();
    await a.page.locator('.list-pane .tree').waitFor();
    await agents.click();
    await a.page.locator('.list-pane .count-strip, .list-pane .agents').first().waitFor();

    const railed = await cols();
    await a.page.getByRole('button', { name: 'Hide list' }).click();
    await list.waitFor({ state: 'detached' });
    await grew(railed);

    await a.page.reload();
    await a.page.waitForSelector('[data-ownership=controlling]');
    assert.equal(await list.count(), 0, 'the list stays hidden after a reload');
    await a.page.getByRole('button', { name: 'Expand sidebar' }).waitFor();

    // A place in the sidebar brings the list back; so do the shortcuts, and the header's button.
    await agents.click();
    await list.waitFor();
    await a.page.keyboard.press('Alt+Meta+b');
    await list.waitFor({ state: 'detached' });
    await a.page.getByRole('button', { name: 'Show list' }).click();
    await list.waitFor();
    await a.page.keyboard.press('Meta+b');
    await a.page.getByRole('button', { name: 'Collapse sidebar' }).waitFor();
    await a.ctx.close();
  });

  test('on a phone, a menu opened while typing leaves focus in the terminal; with a hardware keyboard it takes it', async () => {
    const a = await device('iphone', 'phone-menu');
    await openTarget(a.page);
    const textarea = a.page.locator('.xterm-helper-textarea');
    const insert = a.page.getByRole('button', { name: 'Insert text, image or file' });
    const activeRole = () => a.page.evaluate(() => (document.activeElement?.classList.contains('xterm-helper-textarea') ? 'terminal' : document.activeElement?.getAttribute('role')));
    // Taking focus from the terminal would close the on-screen keyboard.
    await textarea.focus();
    await insert.click();
    await a.page.getByRole('menu').waitFor();
    await sleep(100);
    assert.equal(await activeRole(), 'terminal');
    await a.page.locator('.menu-scrim').click({ position: { x: 14, y: 4 } });
    await a.page.getByRole('menu').waitFor({ state: 'detached' });
    // A key pressed while no on-screen keyboard shows means a hardware keyboard: menus take focus again.
    await textarea.focus();
    await a.page.keyboard.press('Shift');
    await insert.click();
    await a.page.waitForFunction(() => document.activeElement?.getAttribute('role') === 'menuitem');
    await a.page.keyboard.press('Escape');
    await a.page.getByRole('menu').waitFor({ state: 'detached' });
    assert.equal(await activeRole(), 'terminal', 'Escape returns focus to the terminal');
    await a.ctx.close();
  });
});

describe('the on-screen keyboard (iPhone)', () => {
  test('new-item sheets on the Workspaces screen end above the keyboard', async () => {
    const a = await device('iphone', 'phone-kb-sheets');
    await a.page.goto(s.base + '/workspaces');
    await a.page.getByRole('button', { name: /^(New )?workspace$/i }).click();
    const sheet = a.page.getByRole('dialog', { name: 'New workspace' });
    await showKeyboard(a.page, 300);
    await aboveKeyboard(a.page, 300, { Name: sheet.getByLabel('Name'), Folder: sheet.getByLabel(/^Folder/), Create: sheet.getByRole('button', { name: 'Create' }) });
    // Without the keyboard, the sheet goes back to the bottom of the screen.
    await showKeyboard(a.page, 0);
    const b = (await sheet.boundingBox())!;
    assert.equal(Math.round(b.y + b.height), a.page.viewportSize()!.height);
    await a.ctx.close();
  });

  test('pairing: the screen ends above the keyboard and the focused field scrolls into view', async () => {
    // A short screen (an iPhone on its side), so the card doesn't fit above the keyboard.
    const ctx = await browser.newContext({ ...devices['iPhone 15 Pro landscape'], ignoreHTTPSErrors: true, locale: 'en-US' });
    const page = await ctx.newPage();
    await page.goto(s.base + '/');
    const code = page.getByLabel('Pairing code');
    await code.waitFor();
    await showKeyboard(page, 160);
    const pair = page.locator('.pair');
    const box = (await pair.boundingBox())!;
    assert.equal(Math.round(box.y + box.height), page.viewportSize()!.height - 160);
    // The focused code field is above the keyboard: where the text above it is taller (Linux's fonts),
    // the screen scrolls to it.
    await aboveKeyboard(page, 160, { 'pairing code': code });
    // Scrolled to its top, the card starts in view rather than being cut off above it.
    await pair.evaluate((el) => (el.scrollTop = 0));
    const heading = (await page.getByRole('heading', { name: 'Briardr' }).boundingBox())!;
    assert.ok(heading.y >= 0, `the heading starts at ${heading.y}, above the screen`);
    await page.getByLabel('Name for this device').focus();
    await sleep(100);
    await aboveKeyboard(page, 160, { 'device name': page.getByLabel('Name for this device') });
    await ctx.close();
  });

  test('a field low on a scrolling screen scrolls above the keyboard when it opens', async () => {
    const ctx = await browser.newContext({ ...devices['iPhone 15 Pro landscape'], ignoreHTTPSErrors: true, locale: 'en-US' });
    const p = s.run.auth.pair(s.run.auth.createPairingCode().code, 'phone-kb-settings');
    if (!p.ok) throw new Error('pairing failed');
    await ctx.addCookies([{ name: '__Host-briardr', value: p.cookie, domain: 'localhost', path: '/', secure: true, httpOnly: true, sameSite: 'Strict' }]);
    const page = await ctx.newPage();
    await page.goto(s.base + '/settings/herdr');
    const field = page.getByLabel(/^Path to the herdr executable/);
    await field.focus();
    const top = page.viewportSize()!.height - 160;
    assert.ok((await field.boundingBox())!.y + 44 > top, 'the field starts under where the keyboard opens');
    await showKeyboard(page, 160);
    await aboveKeyboard(page, 160, { 'Herdr path': field });
    await ctx.close();
  });
});

describe('the on-screen keyboard (iPad)', () => {
  test('the key bar comes back when the on-screen keyboard shows after a hardware key hid it', async () => {
    const ctx = await browser.newContext({ ...devices['iPad Pro 11'], ignoreHTTPSErrors: true, locale: 'en-US' });
    const p = s.run.auth.pair(s.run.auth.createPairingCode().code, 'pad-kb-bar');
    if (!p.ok) throw new Error('pairing failed');
    await ctx.addCookies([{ name: '__Host-briardr', value: p.cookie, domain: 'localhost', path: '/', secure: true, httpOnly: true, sameSite: 'Strict' }]);
    const page = await ctx.newPage();
    try {
      await openTarget(page);
      const bar = page.locator('.keybar');
      await page.locator('.term-host').click();
      // A key with no on-screen keyboard up means a hardware keyboard, which hides the bar (WebKit's touch
      // emulation reports one touch point, so it starts this way too).
      await page.keyboard.type('a');
      await bar.waitFor({ state: 'detached' });
      // With the bar and its keyboard key gone, a tap puts the focus in the terminal: no on-screen
      // keyboard shows while a hardware one is in use.
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      await tapTerminal(page);
      assert.ok(await typingInTerminal(page), 'a tap with a hardware keyboard didn’t put the focus in the terminal');
      await showKeyboard(page, 300);
      await bar.waitFor();
    } finally {
      await ctx.close();
    }
  });
});

describe('settings', () => {
  test('About shows the build ID, branch and commit of the running page', async () => {
    const a = await device('mac', 'mac-settings');
    await a.page.goto(s.base + '/settings/about');
    const meta = (name: string) => a.page.locator(`meta[name="${name}"]`).getAttribute('content');
    const [build, branch, commit] = [await meta('briardr-version'), await meta('briardr-branch'), await meta('briardr-commit')];
    assert.match(build!, /^[0-9a-f]{12}$/);
    assert.ok(branch && !branch.includes('%'), `branch ${branch}`);
    assert.match(commit!, /^[0-9a-f]{7,}(-dirty)?$|^unknown$/);
    const values = await a.page.locator('#set-about .build-info dd').allInnerTexts();
    assert.equal(values[0], build);
    assert.equal(values[1], branch);
    assert.ok(values[2].startsWith(commit!.replace(/-dirty$/, '')));
    await a.ctx.close();
  });
});

describe('appearance', () => {
  test('a device can stay light or dark whatever its system says, in the terminal too, and go back to following it', async () => {
    const a = await device('iphone', 'phone-theme');
    onTestFinished(() => a.ctx.close().catch(() => {}));
    const refused: string[] = [];
    a.page.on('console', (m) => /Content Security Policy|Refused to/i.test(m.text()) && refused.push(m.text()));
    const page = () => a.page.evaluate(() => ({
      theme: document.documentElement.dataset.theme,
      canvas: getComputedStyle(document.documentElement).getPropertyValue('--bg-canvas').trim().toLowerCase(),
      bar: document.querySelector('meta[name="theme-color"]')!.getAttribute('content'),
    }));
    // The terminal's background as the page resolves it: its colours are the --term-* tokens as built (#fff).
    const terminal = () => a.page.evaluate(() => {
      const probe = document.body.appendChild(document.createElement('i'));
      probe.style.color = (document.querySelector('.term-host') as any).briardrTerminal.term.options.theme.background;
      const color = getComputedStyle(probe).color;
      probe.remove();
      return color;
    });
    const choose = async (label: string) => {
      await a.page.goto(s.base + '/settings/appearance');
      await a.page.locator('#set-appearance label', { hasText: label }).click();
    };
    assert.deepEqual(await page(), { theme: 'light', canvas: '#f6f5f3', bar: '#f6f5f3' }, 'the system is light');

    await choose('Dark');
    assert.deepEqual(await page(), { theme: 'dark', canvas: '#0d0c0b', bar: '#0d0c0b' });
    await a.page.goto(s.base + '/settings');
    await a.page.locator('.set-row', { hasText: 'Appearance' }).getByText('Dark').waitFor();
    await openTarget(a.page);
    assert.equal(await terminal(), 'rgb(10, 10, 9)');
    // Each of the terminal's colours comes from its --term-* token.
    const unset = await a.page.evaluate(() => Object.entries((document.querySelector('.term-host') as any).briardrTerminal.term.options.theme).filter(([, v]) => !CSS.supports('color', v as string)).map(([k]) => k));
    assert.deepEqual(unset, []);
    // The choice is applied before the page paints, so a launch doesn't flash the system's theme.
    await a.page.reload();
    assert.equal((await page()).theme, 'dark');

    await choose('Light');
    await a.page.emulateMedia({ colorScheme: 'dark' });
    assert.equal((await page()).theme, 'light', 'light although the system is dark now');
    await choose('System');
    assert.equal((await page()).theme, 'dark');
    // An open terminal follows a change of theme.
    await openTarget(a.page);
    assert.equal(await terminal(), 'rgb(10, 10, 9)');
    await a.page.emulateMedia({ colorScheme: 'light' });
    await waitUntil('the open terminal to turn light', async () => (await terminal()) === 'rgb(255, 255, 255)');
    assert.equal((await page()).theme, 'light');
    // The theme script is in the page itself, allowed by its hash.
    assert.deepEqual(refused, []);
  });
});

describe('devices', () => {
  test('a device can be renamed; a revoke or a pairing code that fails says so and changes nothing', async () => {
    const a = await device('iphone', 'phone-devices', 'block');
    onTestFinished(() => a.ctx.close().catch(() => {}));
    const other = s.run.auth.pair(s.run.auth.createPairingCode().code, 'old tablet');
    assert.ok(other.ok);
    await a.page.goto(s.base + '/settings/devices');
    const row = (name: string) => a.page.locator('#set-devices .row', { hasText: name });
    await row('old tablet').getByRole('button', { name: 'Rename old tablet' }).click();
    const sheet = a.page.getByRole('dialog', { name: 'Rename device' });
    await sheet.getByLabel('Name').fill('Kitchen tablet');
    await sheet.getByRole('button', { name: 'Save' }).click();
    await row('Kitchen tablet').waitFor();
    assert.equal(await row('old tablet').count(), 0);

    // The host can't do it (here: every change to a device fails).
    await a.page.route((url) => url.pathname.startsWith('/api/devices/'), (route) =>
      route.request().method() === 'GET' ? route.continue() : route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"internal","message":"The host couldn’t save that."}' }),
    );
    await row('Kitchen tablet').getByRole('button', { name: 'Revoke' }).click();
    await a.page.getByRole('dialog', { name: 'Revoke Kitchen tablet?' }).getByRole('button', { name: 'Revoke' }).click();
    await a.page.getByText('The host couldn’t save that.').waitFor();
    await row('Kitchen tablet').waitFor();
    await a.page.getByText('The host couldn’t save that.').waitFor({ state: 'detached' });
    await a.page.getByRole('button', { name: 'Add a device' }).click();
    await a.page.getByText('The host couldn’t save that.').waitFor();
    assert.equal(await a.page.locator('.pair-code').count(), 0);
  });
});

describe('pairing by link', () => {
  test('Add a device shows a QR code; its link opens the pairing screen with the code filled in and out of the address', async () => {
    const a = await device('iphone', 'phone-add-device');
    onTestFinished(() => a.ctx.close().catch(() => {}));
    await a.page.emulateMedia({ colorScheme: 'dark' });
    await a.page.goto(s.base + '/settings/devices');
    const answer = a.page.waitForResponse((r) => r.url().endsWith('/api/devices/pairing-code'));
    await a.page.getByRole('button', { name: 'Add a device' }).click();
    const { code, link } = await (await answer).json();
    assert.equal(link, `${s.base}/#pair=${code}`, 'the code is in the fragment, which reaches no server');
    await a.page.getByRole('img', { name: /^QR code/ }).waitFor();
    assert.equal(await a.page.locator('.pair-code .code').innerText(), code);
    assert.match(await a.page.locator('.pair-code').innerText(), new RegExp(`open ${new URL(link).host} there`));
    // A camera reads dark modules on a light quiet zone, so the dark theme leaves the code as it is.
    assert.equal(await a.page.evaluate(() => document.documentElement.dataset.theme), 'dark');
    const fill = (sel: string) => a.page.locator(sel).evaluate((e) => getComputedStyle(e).fill);
    assert.deepEqual([await fill('.pair-qr rect'), await fill('.pair-qr path')], ['rgb(255, 255, 255)', 'rgb(0, 0, 0)']);
    assert.ok((await a.page.locator('.pair-qr path').getAttribute('d'))!.length > 500);

    // The new device: what its camera opens.
    const ctx = await browser.newContext({ ...devices['iPhone 15 Pro'], ignoreHTTPSErrors: true, locale: 'en-US' });
    onTestFinished(() => ctx.close().catch(() => {}));
    const page = await ctx.newPage();
    let pairings = 0;
    page.on('request', (r) => void (r.url().endsWith('/api/pair') && pairings++));
    await page.goto(link);
    assert.equal(await page.getByLabel('Pairing code').inputValue(), code);
    assert.equal(new URL(page.url()).hash, '', 'the code doesn’t stay in the address');
    await page.getByText('add Briardr to the Home Screen first').waitFor();
    assert.equal(pairings, 0, 'opening the link doesn’t sign in by itself');
    await page.getByLabel('Name for this device').fill('scanned');
    const paired = page.waitForResponse((r) => r.url().endsWith('/api/pair'));
    await page.getByRole('button', { name: 'Sign in' }).click();
    assert.equal((await paired).status(), 200);
    await page.waitForSelector('.count-strip');
  });
});

describe('key bar settings', () => {
  test('the default keys show unless the pane’s app has keys of its own; the keys send what they show', async () => {
    const { ctx, page } = await device('iphone', 'phone-keybar');
    onTestFinished(() => ctx.close().catch(() => {}));
    await page.goto(s.base + '/settings/keybar');
    const section = page.locator('#set-keybar');
    // Default: drop |, add F5.
    await section.getByRole('button', { name: '|, key 1 of 9' }).click(); // a key in the row opens its menu
    await page.getByRole('menuitem', { name: 'Remove' }).click();
    await section.getByRole('group', { name: 'Keys' }).getByRole('button', { name: 'F5', exact: true }).click();
    // The shell gets a row of its own: ⌃R only.
    await section.getByRole('button', { name: 'Add app…' }).click();
    await page.getByRole('menuitem', { name: /^Shell/ }).click();
    assert.equal(await section.getByRole('button', { name: 'Shell', exact: true }).getAttribute('aria-pressed'), 'true');
    // It starts as a copy of the default row; tapping a key in the list below removes it too.
    for (const label of await section.locator('.keybar-row .key').allInnerTexts())
      await section.locator('.keybar-keys').getByText(label, { exact: true }).click();
    await section.getByRole('group', { name: 'Control' }).getByRole('button', { name: 'Control-R', exact: true }).click();
    assert.deepEqual(await section.locator('.keybar-row .key').allInnerTexts(), ['⌃R']);
    // The shell's row while the shell runs…
    await openTarget(page);
    const top = page.locator('.keys-top');
    await waitUntil('the shell’s keys', async () => (await top.locator('.key:not(.key-delete)').allInnerTexts()).join() === '⌃R', 10_000);
    // …and the default row while another program runs.
    await startEcho();
    try {
      await s.run.herdr.refresh();
      await waitUntil('the default keys', async () => (await top.getByRole('button', { name: 'F5', exact: true }).count()) === 1, 15_000);
      assert.equal(await top.getByRole('button', { name: '|', exact: true }).count(), 0);
      await top.getByRole('button', { name: 'F5', exact: true }).click();
      await expectBytes(hex('\x1b[15~'));
    } finally {
      await stopEcho();
    }
  });
});

describe('notes', () => {
  test('notes autosave on the Mac, show on another device, and never overwrite silently', async () => {
    const a = await device('iphone', 'phone-notes');
    onTestFinished(() => a.ctx.close().catch(() => {}));
    await openTarget(a.page);
    await a.page.getByRole('tab', { name: 'Notes' }).click();
    await a.page.getByRole('button', { name: 'New note' }).click();
    const area = a.page.getByLabel('Note for ui target');
    await area.fill('Next: ask Claude to add retries\nCheck the flaky test');
    await a.page.getByText(`Saved on the ${host.noun}`).waitFor();
    // A second device sees the same note as a card and opens it.
    const b = await device('mac', 'mac-notes');
    onTestFinished(() => b.ctx.close().catch(() => {}));
    await b.page.goto(s.base + `/stream/${encodeURIComponent(ws.pane)}/notes`);
    await b.page.locator('.note-card', { hasText: 'add retries' }).getByRole('button', { name: 'Edit' }).click();
    const bArea = b.page.getByLabel('Note for ui target');
    await b.page.waitForFunction(() => (document.querySelector('.notes-area') as HTMLTextAreaElement)?.value.includes('add retries'));
    // The phone edits while offline; meanwhile the Mac saves another version. When the phone is back,
    // its draft is based on an older revision: Briardr must ask instead of overwriting.
    await a.ctx.setOffline(true);
    await area.fill('Phone version');
    await a.page.getByText('Not saved yet').waitFor();
    await bArea.fill('Mac version');
    await b.page.getByText(`Saved on the ${host.noun}`).waitFor();
    await a.ctx.setOffline(false);
    await a.page.getByText('Changed on another device').first().waitFor({ timeout: 10000 });
    assert.equal(await area.inputValue(), 'Phone version', 'the phone’s text is still there while you decide');
    await a.page.getByRole('button', { name: 'Keep mine' }).click();
    await a.page.getByText(`Saved on the ${host.noun}`).waitFor();
    // After a reload the open note is still there.
    await a.page.reload(); // relaunch restores the Notes surface and the open note
    await a.page.waitForFunction(() => (document.querySelector('.notes-area') as HTMLTextAreaElement)?.value === 'Phone version');
    // Back in the list, the Mac's card picks up the phone's version.
    await b.page.getByRole('button', { name: 'All notes' }).click();
    await b.page.locator('.note-card', { hasText: 'Phone version' }).waitFor();
  });

  test('a pasted image is saved with the note and shown in Preview; only the editor scrolls', async () => {
    const a = await device('iphone', 'phone-notes-image');
    onTestFinished(() => a.ctx.close().catch(() => {}));
    await openTarget(a.page);
    await a.page.getByRole('tab', { name: 'Notes' }).click();
    await a.page.getByRole('button', { name: 'New note' }).click();
    const area = a.page.getByLabel('Note for ui target');
    await a.page.waitForFunction(() => document.activeElement?.classList.contains('notes-area')); // a new note is ready to type
    await area.fill(Array.from({ length: 80 }, (_, i) => `line ${i}`).join('\n'));
    // iOS zooms the page when a focused field's text is under 16px.
    assert.ok(parseFloat(await area.evaluate((e) => getComputedStyle(e).fontSize)) >= 16);
    const scroll = await a.page.evaluate(() => {
      const s = document.querySelector('.surface.notes')!;
      const t = document.querySelector('.notes-area')!;
      return { page: s.scrollHeight - s.clientHeight, editor: t.scrollHeight - t.clientHeight };
    });
    assert.equal(scroll.page, 0, 'the surface itself never scrolls');
    assert.ok(scroll.editor > 0, 'the editor scrolls its own text');
    await area.evaluate(async (el) => {
      const c = document.createElement('canvas');
      c.width = c.height = 40;
      c.getContext('2d')!.fillRect(0, 0, 40, 40);
      const blob: Blob = await new Promise((r) => c.toBlob((b) => r(b!), 'image/png'));
      const dt = new DataTransfer();
      dt.items.add(new File([blob], 'screenshot.png', { type: 'image/png' }));
      (el as HTMLTextAreaElement).setSelectionRange(0, 0);
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    });
    await a.page.waitForFunction(() => /^!\[screenshot\]\(note:[a-f0-9]{24}\.png\)\n/.test((document.querySelector('.notes-area') as HTMLTextAreaElement).value));
    await a.page.getByText(`Saved on the ${host.noun}`).waitFor();
    await a.page.getByRole('button', { name: 'Preview' }).click();
    const img = a.page.locator('.notes-preview img[alt="screenshot"]');
    await a.page.waitForFunction(() => (document.querySelector('.notes-preview img') as HTMLImageElement | null)?.naturalWidth === 40);
    assert.match((await img.getAttribute('src'))!, /\/notes\/images\/[a-f0-9]{24}\.png$/);
    // In the list, the long note is a card cut off at a fixed height, with its image.
    await a.page.getByRole('button', { name: 'All notes' }).click();
    const card = a.page.locator('.note-card', { hasText: 'line 0' });
    await card.locator('img[alt="screenshot"]').waitFor();
    const body = await card.locator('.note-card-body').evaluate((e) => ({ h: e.clientHeight, full: e.scrollHeight, clipped: e.classList.contains('is-clipped') }));
    assert.ok(body.h <= 170 && body.full > body.h && body.clipped, `card is cut off (${body.h} of ${body.full}px)`);
  });

  test('Send to terminal pastes the note once and never presses Enter; a card can be sent, copied and deleted', async () => {
    const a = await device('iphone', 'phone-notes-insert');
    onTestFinished(() => a.ctx.close().catch(() => {}));
    await openTarget(a.page);
    await startEcho();
    onTestFinished(stopEcho);
    await a.page.getByRole('tab', { name: 'Notes' }).click();
    await a.page.getByRole('button', { name: 'New note' }).click();
    await a.page.getByLabel('Note for ui target').fill('prompt from notes');
    await a.page.getByRole('button', { name: 'Send to terminal' }).click();
    await expectBytes(hex('\x1b[200~prompt from notes\x1b[201~'));
    await sleep(300);
    assert.ok(!(await bytesSeen()).join('').endsWith('0d'), 'no Enter');
    await a.page.getByText(`Saved on the ${host.noun}`).waitFor();
    // A second note; both show as cards, newest first.
    await a.page.getByRole('button', { name: 'All notes' }).click();
    await a.page.getByRole('button', { name: 'New note' }).click();
    await a.page.getByLabel('Note for ui target').fill('second prompt');
    await a.page.getByText(`Saved on the ${host.noun}`).waitFor();
    await a.page.getByRole('button', { name: 'All notes' }).click();
    const cards = a.page.locator('.note-card');
    await cards.filter({ hasText: 'second prompt' }).waitFor();
    assert.match((await cards.first().textContent())!, /second prompt/);
    const card = cards.filter({ hasText: 'prompt from notes' });
    await card.getByRole('button', { name: 'Send to terminal' }).click();
    await expectBytes(hex('\x1b[200~prompt from notes\x1b[201~'));
    await a.ctx.grantPermissions(['clipboard-read', 'clipboard-write']).catch(() => {});
    await card.getByRole('button', { name: 'Copy' }).click();
    await a.page.getByText('Copied').waitFor({ timeout: 3000 }).catch(() => {}); // WebKit may refuse the clipboard; the toast says so
    // Delete asks first, then removes it from the Mac.
    await card.getByRole('button', { name: 'Delete note' }).click();
    await a.page.getByRole('button', { name: 'Delete', exact: true }).click();
    await card.waitFor({ state: 'detached' });
    const left = await a.page.evaluate(async (p) => (await (await fetch(`/api/streams/${encodeURIComponent(p)}/notes`)).json()).notes.map((n: any) => n.text), ws.pane);
    assert.ok(!left.includes('prompt from notes') && left.includes('second prompt'), JSON.stringify(left));
  });

  test('a note’s image is sent to the terminal as the path of a copy, on its own line, so agents attach it', async () => {
    const a = await device('iphone', 'phone-notes-image-send');
    onTestFinished(() => a.ctx.close().catch(() => {}));
    await openTarget(a.page);
    await startEcho();
    onTestFinished(stopEcho);
    // A note with an image, saved from another device.
    const name = await a.page.evaluate(async (p) => {
      const c = document.createElement('canvas');
      c.width = c.height = 8;
      const blob: Blob = await new Promise((r) => c.toBlob((b) => r(b!), 'image/png'));
      const base = `/api/streams/${encodeURIComponent(p)}/notes`;
      const { name } = await (await fetch(`${base}/images`, { method: 'POST', body: blob })).json();
      const text = `Fix this layout:\n![screenshot](note:${name})\nthen run the tests`;
      await fetch(`${base}/e5e5e5e5e5e5e5e5`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text, baseRevision: 0 }) });
      return name as string;
    }, ws.pane);
    await a.page.getByRole('tab', { name: 'Notes' }).click();
    await a.page.locator('.note-card', { hasText: 'Fix this layout' }).getByRole('button', { name: 'Send to terminal' }).click();
    let m: RegExpMatchArray | undefined;
    for (let i = 0; i < 40 && !m; i++) {
      await sleep(100);
      const all = Buffer.from((await bytesSeen()).join(''), 'hex').toString('latin1');
      m = [...all.matchAll(/\x1b\[200~(.*?)\x1b\[201~/gs)].filter((x) => x[1].includes('Fix this layout')).pop();
    }
    assert.ok(m, 'the note went as one bracketed paste');
    const [first, p, last] = m![1].split('\n');
    assert.deepEqual([first, last], ['Fix this layout:', 'then run the tests']);
    assert.match(p, new RegExp(`briardr-uploads/[0-9a-f]{24}/${name}$`), 'the image is a bare path on its own line');
    const fs = await import('node:fs');
    assert.equal(fs.readFileSync(p).toString('latin1', 1, 4), 'PNG');
    await sleep(300);
    assert.ok(!(await bytesSeen()).join('').endsWith('0d'), 'no Enter');
    fs.rmSync(path.dirname(p), { recursive: true });
  });
});

describe('Files prompt', () => {
  test('lines picked in two files go to the terminal with a question, as one paste and without Enter', async () => {
    const fs = await import('node:fs');
    fs.mkdirSync(path.join(ws.dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(ws.dir, 'src', 'a.ts'), 'const one = 1;\nconst two = 2;\nconst three = 3;\nconst four = 4;\nconst five = 5;\n');
    fs.writeFileSync(path.join(ws.dir, 'notes.md'), 'Some text with ``` a fence\nsecond line\n');
    const a = await device('iphone', 'phone-files-prompt');
    onTestFinished(() => a.ctx.close().catch(() => {}));
    await openTarget(a.page);
    await startEcho();
    onTestFinished(stopEcho);
    await a.page.getByRole('tab', { name: 'Files' }).click();
    await a.page.getByRole('button', { name: 'src, folder' }).click();
    await a.page.getByRole('button', { name: 'a.ts', exact: true }).click();
    const line = (n: number) => a.page.locator('.code .cl').nth(n - 1);
    await line(1).waitFor();
    // Tapping a number picks that line, a second number makes a range; tapping the code doesn't.
    await line(4).click({ position: { x: 14, y: 4 } });
    await a.page.locator('.fv-sel-label', { hasText: 'Line 4' }).waitFor();
    await line(2).click({ position: { x: 14, y: 4 } });
    await a.page.locator('.fv-sel-label', { hasText: 'Lines 2–4' }).waitFor();
    await line(5).locator('.lc').click();
    await a.page.locator('.fv-sel-label', { hasText: 'Lines 2–4' }).waitFor();
    await a.page.getByRole('button', { name: 'Add to prompt' }).click();
    await a.page.getByRole('region', { name: 'Prompt' }).getByText('1 snippet from 1 file').waitFor();
    assert.equal(await a.page.locator('.code .cl.is-added').count(), 3);
    // Selecting text picks the lines it touches.
    await a.page.getByRole('button', { name: 'Back to folder' }).click();
    await a.page.getByRole('button', { name: 'notes.md', exact: true }).click();
    await line(2).waitFor();
    await a.page.evaluate(() => {
      const lines = document.querySelectorAll('.code .lc');
      const text = (el: Element) => document.createTreeWalker(el, NodeFilter.SHOW_TEXT).nextNode()!;
      const r = document.createRange();
      r.setStart(text(lines[0]), 2);
      r.setEnd(text(lines[1]), 3);
      document.getSelection()!.removeAllRanges();
      document.getSelection()!.addRange(r);
    });
    await a.page.locator('.fv-sel-label', { hasText: 'Lines 1–2' }).waitFor();
    await a.page.getByRole('button', { name: 'Add & ask…' }).click();
    await a.page.getByLabel('Question or instructions').fill('Why are these here?');
    await a.page.getByRole('button', { name: 'Send to terminal' }).click();
    const expected = 'Why are these here?\n\nsrc/a.ts 2-4\n```ts\nconst two = 2;\nconst three = 3;\nconst four = 4;\n```\n\nnotes.md 1-2\n````md\nSome text with ``` a fence\nsecond line\n````';
    await expectBytes(hex(`\x1b[200~${expected}\x1b[201~`));
    await sleep(300);
    assert.ok(!(await bytesSeen()).join('').endsWith('0d'), 'no Enter');
    // Sending clears the prompt and shows the terminal, where Enter is pressed.
    await a.page.waitForSelector('[role=tab][aria-selected=true]:has-text("Terminal")');
    const stored = await a.page.evaluate(() => localStorage.getItem('briardr.files.prompt'));
    assert.equal(stored, '{}');
  });
});

describe('Changes review', () => {
  test('lines picked in a diff take a comment; the comments go to the terminal as one paste, without Enter', async () => {
    const fs = await import('node:fs');
    const { execFileSync } = await import('node:child_process');
    const repo = testPane('briardr-ui-changes');
    onTestFinished(() => closeWorkspace(repo.workspace));
    herdr('pane', 'rename', repo.pane, 'changes target');
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: repo.dir });
    git('init', '-q');
    fs.writeFileSync(path.join(repo.dir, 'a.txt'), 'one\ntwo\nthree\n');
    git('add', 'a.txt');
    git('commit', '-q', '-m', 'first');
    fs.writeFileSync(path.join(repo.dir, 'a.txt'), 'one\nTWO\nthree\n');
    await s.run.herdr.refresh();

    const a = await device('iphone', 'phone-changes-review');
    onTestFinished(() => a.ctx.close().catch(() => {}));
    const pastes: string[] = [];
    a.page.on('websocket', (sock) => sock.on('framesent', ({ payload }) => {
      if (typeof payload !== 'string') return;
      try { const m = JSON.parse(payload); if (m.t === 'input') pastes.push(m.paste ? m.paste.text : JSON.stringify(m)); } catch {}
    }));
    await a.page.goto(s.base + '/workspaces');
    await a.page.locator('.tree-streams .row-main', { hasText: 'changes target' }).click();
    await a.page.waitForSelector('[data-ownership=controlling]');
    await a.page.getByRole('tab', { name: 'Changes' }).click();
    await a.page.locator('.file-toggle', { hasText: 'a.txt' }).click();
    const diff = a.page.getByRole('region', { name: 'Diff of a.txt' });
    // Tapping a number picks that line, a second number makes a range; tapping the text doesn't.
    await diff.locator('.dl-add').click({ position: { x: 14, y: 4 } });
    await a.page.locator('.diff-sel-label', { hasText: 'Line 2' }).waitFor();
    await diff.locator('.dl-ctx').last().click({ position: { x: 14, y: 4 } });
    await a.page.locator('.diff-sel-label', { hasText: 'Lines 2–3' }).waitFor();
    await diff.locator('.dl-del').click({ position: { x: 120, y: 4 } });
    await a.page.locator('.diff-sel-label', { hasText: 'Lines 2–3' }).waitFor();
    await a.page.getByRole('button', { name: 'Comment…' }).click();
    await a.page.getByLabel('Comment', { exact: true }).fill('Use a constant');
    await a.page.getByRole('button', { name: 'Add comment' }).click();
    assert.equal(await diff.locator('.is-noted').count(), 2);

    const bar = a.page.getByRole('region', { name: 'Review', exact: true });
    await bar.getByText('1 comment for the agent').waitFor();
    await bar.getByRole('button', { name: 'Review…' }).click();
    await a.page.getByLabel('Note for the agent (optional)').fill('Small review');
    await a.page.getByRole('button', { name: 'Send to terminal' }).click();
    // Sending clears the review and shows the terminal, where Enter is pressed.
    await a.page.waitForSelector('[role=tab][aria-selected=true]:has-text("Terminal")');
    await sleep(300);
    assert.deepEqual(pastes, ['Small review\n\na.txt 2-3\n```diff\n+TWO\n three\n```\nUse a constant'], 'one paste and no Enter');
    assert.equal(await a.page.evaluate(() => localStorage.getItem('briardr.changes.review')), '{}');

    // In a long diff the selection bar stays in view, above the review bar.
    const long = Array.from({ length: 120 }, (_, i) => `line ${i + 1}`).join('\n') + '\n';
    fs.writeFileSync(path.join(repo.dir, 'b.txt'), long);
    git('add', 'b.txt');
    git('commit', '-q', '-m', 'second');
    fs.writeFileSync(path.join(repo.dir, 'b.txt'), long.replace(/^line \d*3$/gm, '$& changed'));
    await a.page.getByRole('tab', { name: 'Changes' }).click();
    await a.page.getByRole('button', { name: 'Refresh changes' }).click();
    await a.page.locator('.file-toggle', { hasText: 'b.txt' }).click();
    const tall = a.page.getByRole('region', { name: 'Diff of b.txt' });
    await tall.locator('.dl-add').first().click({ position: { x: 14, y: 4 } });
    await a.page.getByRole('button', { name: 'Comment…' }).click();
    await a.page.getByLabel('Comment', { exact: true }).fill('First');
    await a.page.getByRole('button', { name: 'Add comment' }).click();
    await bar.getByText('1 comment for the agent').waitFor();
    await tall.locator('.dl-ctx').first().click({ position: { x: 14, y: 4 } });
    await a.page.locator('.diff-sel-label', { hasText: 'Line 1' }).waitFor();
    const viewport = a.page.viewportSize()!;
    const selbar = (await a.page.getByRole('toolbar', { name: 'Selected lines' }).boundingBox())!;
    const review = (await bar.boundingBox())!;
    assert.ok(selbar.y + selbar.height <= review.y, 'the selection bar sits above the review bar');
    assert.ok(review.y + review.height <= viewport.height, 'both are in view');
  });

  test('on a branch with commits of its own, Changes also shows everything since the branch it started from', async () => {
    const fs = await import('node:fs');
    const { execFileSync } = await import('node:child_process');
    const repo = testPane('briardr-ui-changes-base');
    onTestFinished(() => closeWorkspace(repo.workspace));
    herdr('pane', 'rename', repo.pane, 'branch target');
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: repo.dir });
    git('init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(repo.dir, 'a.txt'), 'one\n');
    git('add', '.');
    git('commit', '-q', '-m', 'first');
    git('checkout', '-q', '-b', 'feature');
    fs.writeFileSync(path.join(repo.dir, 'b.txt'), 'committed work\n');
    git('add', '.');
    git('commit', '-q', '-m', 'work');
    fs.writeFileSync(path.join(repo.dir, 'a.txt'), 'one\ntwo\n');
    await s.run.herdr.refresh();

    const a = await device('iphone', 'phone-changes-base');
    onTestFinished(() => a.ctx.close().catch(() => {}));
    await a.page.goto(s.base + '/workspaces');
    await a.page.locator('.tree-streams .row-main', { hasText: 'branch target' }).click();
    await a.page.waitForSelector('[data-ownership=controlling]');
    await a.page.getByRole('tab', { name: 'Changes' }).click();
    const files = () => a.page.locator('.file-toggle .file-path').allInnerTexts();
    await a.page.locator('.file-toggle', { hasText: 'a.txt' }).click();
    assert.deepEqual(await files(), ['a.txt'], 'uncommitted work first');
    await a.page.getByLabel('Reviewed a.txt on this device').check();
    const diffA = a.page.getByRole('region', { name: 'Diff of a.txt' });
    await diffA.locator('.dl-add').click({ position: { x: 14, y: 4 } });
    await a.page.getByRole('button', { name: 'Comment…' }).click();
    await a.page.getByLabel('Comment', { exact: true }).fill('Say why');
    await a.page.getByRole('button', { name: 'Add comment' }).click();
    await diffA.locator('.is-noted').waitFor();

    const compare = a.page.getByRole('group', { name: 'Compare with' });
    await compare.getByRole('button', { name: 'Since main' }).click();
    await a.page.locator('.file-toggle', { hasText: 'b.txt' }).waitFor();
    assert.deepEqual((await files()).sort(), ['a.txt', 'b.txt']);
    assert.equal(await a.page.getByLabel('Reviewed a.txt on this device').isChecked(), false, 'a mark on the uncommitted change isn’t one on the whole branch');
    // Nor does a comment written on the uncommitted change mark lines of this view's diff.
    await diffA.locator('.is-noted').waitFor({ state: 'detached' });
    await a.page.locator('.file-toggle', { hasText: 'b.txt' }).click();
    await a.page.getByRole('region', { name: 'Diff of b.txt' }).locator('.dl-add', { hasText: 'committed work' }).waitFor();

    await compare.getByRole('button', { name: 'Uncommitted' }).click();
    await a.page.locator('.file-toggle', { hasText: 'b.txt' }).waitFor({ state: 'detached' });
    assert.equal(await a.page.getByLabel('Reviewed a.txt on this device').isChecked(), true);
    await diffA.locator('.is-noted').waitFor();
  });
});
