// TerminalController: one xterm.js view of one Herdr pane, with its live connection.
//
// Ownership: 'controlling' and 'watching' are distinct states. Opening asks for control without
// takeover; if another client controls the pane, the view falls back to watching and the user may
// confirm Take Over. Leaving, locking, or backgrounding releases control; returning reconnects.
//
// No replay: each WebSocket is one generation. Nothing typed, pasted, uploaded or gestured is
// queued while disconnected or connecting; it's dropped (and the user told), never sent later.
import { SerializeAddon } from '@xterm/addon-serialize';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import { WebglAddon } from '@xterm/addon-webgl';
import { Terminal, type ITheme } from '@xterm/xterm';
import { randomId, wsUrl } from '../api.ts';
import { state, type State } from '../reactive.svelte.ts';
import { anon, networkKind, record } from '../diag.ts';
import { idbGet, idbSet, type CachedScreen } from '../idb.ts';
import { viewportInset } from '../keyboard.svelte.ts';
import type { CloseCategory, TermMessage, TermRequest } from '../protocol.ts';
import { PROTOCOL, ReconnectingSocket } from '../socket.ts';
import { TerminalImages } from './images.ts';
import { applyModsToText, fromKeyEvent, type Outgoing } from './keys.ts';
import { registerFileLinks, TerminalFiles, type FileLink, type FileSource, type TerminalFile } from './files.ts';
import { linkAt, registerLinkProvider, selectedText } from './links.ts';
import { activeMods, consumeMods } from './mods.ts';
import { theHost, TheHost } from '../host.ts';
import { onThemeChange } from '../theme.ts';
import { deferUpdatesWhile } from '../updates.ts';

// An update doesn't reload the app out from under someone typing in a terminal (web/src/updates.ts).
let lastInput = 0;
deferUpdatesWhile(() => (Date.now() - lastInput < 30_000 ? 'you stop typing in the terminal' : null));

export type Ownership =
  | 'idle' // not attached (restored, backgrounded, or not started)
  | 'connecting'
  | 'controlling'
  | 'watching'
  | 'reconnecting'
  | 'gone' // pane no longer exists
  | 'error';

export interface TermStatus {
  ownership: Ownership;
  /** Why we're watching instead of controlling, if relevant. */
  watchReason: 'peek' | 'busy' | 'taken_over' | 'released' | 'chosen' | null;
  message: string | null;
  /** Mac's terminal size as last reported. */
  width: number;
  height: number;
  /** Time the screen content was last confirmed live (ms, device clock). */
  liveAt: number | null;
  cachedAt: number | null;
  retryAt: number | null;
}

/** Lines of a herdr-core stream's history this terminal keeps (its first paint sends 500). */
const RAW_SCROLLBACK = 1000;
const RESIZE_DEBOUNCE = 250;
/** The most output kept back while text is being selected. */
const MAX_HELD_BYTES = 4 * 1024 * 1024;
/** The server confirms a hand back by closing the connection, at most 1.5 s after it (RELEASE_GRACE in
 *  server/src/herdr/stream.rs). */
const RELEASE_WAIT = 2000;

/** xterm's colours for the page's theme now: the --term-* tokens in styles.css, which xterm can't read itself. */
function terminalTheme(): ITheme {
  const styles = getComputedStyle(document.documentElement);
  const c = (name: string) => styles.getPropertyValue(`--term-${name}`).trim();
  return {
    background: c('bg'), foreground: c('fg'), cursor: c('fg'), cursorAccent: c('bg'), selectionBackground: c('selection'),
    black: c('black'), red: c('red'), green: c('green'), yellow: c('yellow'), blue: c('blue'), magenta: c('magenta'), cyan: c('cyan'), white: c('white'),
    brightBlack: c('bright-black'), brightRed: c('bright-red'), brightGreen: c('bright-green'), brightYellow: c('bright-yellow'),
    brightBlue: c('bright-blue'), brightMagenta: c('bright-magenta'), brightCyan: c('bright-cyan'), brightWhite: c('bright-white'),
  };
}

export interface ControllerOptions {
  streamId: string;
  mode: 'control' | 'observe';
  fontSize: number;
  screenReader: boolean;
  onLink: (url: string) => void;
  /** Files named in the terminal's text; without it, as in Peek, they are just text. */
  files?: FileSource & { open(file: TerminalFile): void };
  onNotice: (text: string) => void;
}

/** What was pasted into a terminal: text, or a file (an image from the clipboard). */
export type Pasted = { text: string } | { file: File };

export class TerminalController {
  readonly term: Terminal;
  readonly status: State<TermStatus>;
  readonly generation = state(0);
  /** Output has come in that isn't shown yet, because text is being selected (`holdOutput`). */
  readonly paused = state(false);
  readonly opts: ControllerOptions;
  /** Takes what's pasted into this terminal (its stream's screen reviews files and long text). Without
   *  one, as in Peek, a paste goes nowhere: never to another terminal that's open. */
  onPaste: ((p: Pasted) => void) | null = null;
  private serialize = new SerializeAddon();
  private socket = new ReconnectingSocket<TermMessage, TermRequest>({ name: 'term', maxWait: 15_000, reconnect: () => this.connect(this.wantMode, false) });
  private clientSession = randomId(10);
  private inputId = 0;
  private host: HTMLElement | null = null;
  private screen: HTMLElement | null = null;
  private resizeObs: ResizeObserver | null = null;
  private resizeTimer: number | null = null;
  private lastSentSize = '';
  private wantMode: 'control' | 'observe';
  private saveTimer: number | null = null;
  private disposed = false;
  /** The stream is the program's own output (herdr-core): this terminal keeps its history. */
  private raw = false;
  /** The program takes the mouse, so scrolling goes to it (herdr-core says; Herdr TUI doesn't). */
  private programMouse = false;
  /** Output that waits for the end of a selection, null while there is none. */
  private held: Uint8Array[] | null = null;
  private heldBytes = 0;
  private webgl: WebglAddon | null = null;
  private images: TerminalImages;
  private files: TerminalFiles | null = null;
  private desired = { cols: 80, rows: 24 };
  private themeOff: () => void;

  constructor(opts: ControllerOptions) {
    this.opts = opts;
    this.wantMode = opts.mode;
    this.status = state<TermStatus>({ ownership: 'idle', watchReason: opts.mode === 'observe' ? 'peek' : null, message: null, width: 0, height: 0, liveAt: null, cachedAt: null, retryAt: null });
    this.term = new Terminal({
      scrollback: 0, // Herdr TUI and the program own history; a herdr-core stream turns it on (hello.raw)
      fontFamily: 'ui-monospace, "SF Mono", SFMono-Regular, Menlo, Monaco, monospace',
      fontSize: opts.fontSize,
      lineHeight: 1.12,
      cursorBlink: false,
      allowProposedApi: true,
      convertEol: false,
      disableStdin: opts.mode === 'observe',
      screenReaderMode: opts.screenReader,
      macOptionIsMeta: false,
      theme: terminalTheme(),
      linkHandler: {
        // Not a drag that selected text in the link (as in registerLinkProvider).
        activate: (_e, uri) => void (this.term.hasSelection() || this.opts.onLink(uri)),
        allowNonHttpProtocols: true, // onLink opens web links and files, and refuses the rest
      },
    });
    this.term.loadAddon(this.serialize);
    this.term.loadAddon(new Unicode11Addon());
    this.term.unicode.activeVersion = '11';
    this.images = new TerminalImages(this.term, (version) => `/api/streams/${encodeURIComponent(opts.streamId)}/images/${version}`);
    // Removed in dispose(): a listener left on the theme keeps the whole terminal reachable.
    this.themeOff = onThemeChange(() => (this.term.options.theme = terminalTheme()));

    // Typed text (on-screen keyboard or hardware keyboard) arrives here, and so do the terminal's own
    // replies to the program's queries. xterm marks typing just before (a private event); without
    // it, everything counts as typed.
    const core = (this.term as any)._core?.coreService;
    let typed = false;
    core?.onUserInput?.(() => (typed = true));
    this.term.onData((data) => {
      const user = typed || !core?.onUserInput;
      typed = false;
      if (user) this.onTyped(data);
      else this.onReply(data);
    });
    this.term.attachCustomKeyEventHandler((e) => this.onKey(e));
    registerLinkProvider(this.term, (url) => this.opts.onLink(url));
    if (opts.files) {
      this.files = new TerminalFiles(this.term, opts.files);
      registerFileLinks(this.term, this.files, opts.files.open);
    }
  }

  // ---------- view ----------

  mount(host: HTMLElement, screen: HTMLElement) {
    this.host = host;
    this.screen = screen;
    (host as any).briardrTerminal = this; // lets automated UI checks locate cells; no effect otherwise
    this.term.open(screen);
    if (this.opts.mode === 'control') {
      try {
        this.webgl = new WebglAddon();
        this.webgl.onContextLoss(() => {
          this.webgl?.dispose();
          this.webgl = null;
        });
        this.term.loadAddon(this.webgl);
      } catch {
        this.webgl = null;
      }
    }
    const ta = this.term.textarea;
    if (ta) {
      ta.setAttribute('autocapitalize', 'off');
      ta.setAttribute('autocorrect', 'off');
      ta.setAttribute('autocomplete', 'off');
      ta.setAttribute('spellcheck', 'false');
      ta.setAttribute('enterkeyhint', 'enter');
      ta.setAttribute('aria-label', 'Terminal input');
      ta.addEventListener('paste', (e) => this.onPasteEvent(e), true);
    }
    // ⌘C, before xterm's own handler.
    this.term.element?.addEventListener('copy', (e) => this.onCopyEvent(e), true);
    this.resizeObs = new ResizeObserver(() => this.scheduleResize());
    this.resizeObs.observe(host);
    this.loadCache();
  }

  /** Visible cell metrics (CSS px). */
  cell(): { w: number; h: number } {
    const dims = (this.term as any)._core?._renderService?.dimensions?.css?.cell;
    if (dims?.width && dims?.height) return { w: dims.width, h: dims.height };
    return { w: this.opts.fontSize * 0.6, h: this.opts.fontSize * 1.12 * 1.2 };
  }

  /** Columns and rows that fit the visible area (above the on-screen keyboard while it's up). */
  fit(): { cols: number; rows: number } {
    if (!this.host) return this.desired;
    const { w, h } = this.cell();
    const r = this.host.getBoundingClientRect();
    const cols = Math.max(20, Math.floor((r.width - 4) / w));
    const rows = Math.max(6, Math.floor((r.height - 2) / h));
    return { cols, rows };
  }

  private scheduleResize() {
    if (this.resizeTimer) clearTimeout(this.resizeTimer);
    this.resizeTimer = window.setTimeout(() => {
      this.resizeTimer = null;
      // A hidden terminal (another surface is showing) has no real size; never resize the Mac for it.
      const r = this.host?.getBoundingClientRect();
      if (!r || r.width < 80 || r.height < 60) return;
      const want = this.fit();
      this.desired = want;
      // Rotation, a window resize, or the on-screen keyboard opening or closing.
      if (this.status.value.ownership === 'controlling') this.sendResize(want.cols, want.rows);
    }, RESIZE_DEBOUNCE);
  }

  private sendResize(cols: number, rows: number) {
    const key = `${cols}x${rows}`;
    if (key === this.lastSentSize) return;
    this.lastSentSize = key;
    this.send({ t: 'resize', cols, rows });
    record('term_resize', { cols, rows });
  }

  /** Where the screen's cells are, in client coordinates (scaled down while watching a larger screen). */
  grid(): { left: number; top: number; w: number; h: number } {
    const el = this.term.element?.querySelector('.xterm-screen');
    const r = (el || this.screen!).getBoundingClientRect();
    const { w, h } = this.cell();
    return { left: r.left, top: r.top, w: (el && r.width / this.term.cols) || w, h: (el && r.height / this.term.rows) || h };
  }

  /** Grid position for a point in client coordinates. */
  cellAt(clientX: number, clientY: number): { col: number; row: number } {
    const { left, top, w, h } = this.grid();
    const col = Math.max(0, Math.min(this.term.cols - 1, Math.floor((clientX - left) / w)));
    const row = Math.max(0, Math.min(this.term.rows - 1, Math.floor((clientY - top) / h)));
    return { col, row };
  }

  linkAt(col: number, row: number): string | null {
    return linkAt(this.term, col, this.term.buffer.active.viewportY + row);
  }

  /** The file named at a cell of the screen; null right away where the text can't name one. */
  fileAt(col: number, row: number): Promise<FileLink | null> | null {
    return this.files?.at(col, this.term.buffer.active.viewportY + row) ?? null;
  }

  /** The same, if it's known without asking the server. */
  knownFileAt(col: number, row: number): FileLink | null {
    return this.files?.known(col, this.term.buffer.active.viewportY + row) ?? null;
  }

  /** The address of the image shown in a cell of the screen. */
  imageAt(col: number, row: number): string | null {
    return this.images.at(col, row);
  }

  setFontSize(px: number) {
    this.opts.fontSize = px;
    this.term.options.fontSize = px;
    this.scheduleResize();
  }

  focus() {
    if (this.status.value.ownership === 'controlling') this.term.focus();
  }

  blur() {
    this.term.blur();
    (this.term.textarea as HTMLTextAreaElement | undefined)?.blur();
  }

  // ---------- cache (offline screens) ----------

  private async loadCache() {
    const c = await idbGet<CachedScreen>(`screen:${this.opts.streamId}`);
    if (!c || this.status.value.liveAt || this.disposed) return;
    this.term.resize(Math.max(2, c.cols), Math.max(2, c.rows));
    this.term.write(c.data);
    this.status.value = { ...this.status.value, cachedAt: c.savedAt, width: c.cols, height: c.rows };
  }

  private scheduleSave() {
    if (this.saveTimer) return;
    this.saveTimer = window.setTimeout(() => {
      this.saveTimer = null;
      this.saveNow();
    }, 2000);
  }

  private saveNow() {
    if (!this.status.value.liveAt) return;
    try {
      const data = this.serialize.serialize({ scrollback: 0 });
      idbSet(`screen:${this.opts.streamId}`, { data, cols: this.term.cols, rows: this.term.rows, savedAt: Date.now() } satisfies CachedScreen);
    } catch {}
  }

  // ---------- connection ----------

  /** Attach (or re-attach). takeover=true only after the user confirmed Take Over. */
  connect(mode: 'control' | 'observe' = this.wantMode, takeover = false) {
    if (this.disposed) return;
    this.endSelection();
    this.wantMode = mode;
    this.generation.value++;
    const { cols, rows } = this.fit();
    this.desired = { cols, rows };
    this.lastSentSize = mode === 'control' ? `${cols}x${rows}` : '';
    const q = new URLSearchParams({ v: String(PROTOCOL), pane: this.opts.streamId, mode, session: this.clientSession, cols: String(cols), rows: String(rows), ...(takeover ? { takeover: '1' } : {}) });
    const t0 = performance.now();
    this.status.value = { ...this.status.value, ownership: this.status.value.ownership === 'reconnecting' ? 'reconnecting' : 'connecting', message: null, retryAt: null };
    record('term_connect', { mode, takeover, stream: anon(this.opts.streamId), net: networkKind() });
    let gotLive = false;
    // Replaces the connection before this one: nothing it sent from now on reaches this terminal.
    this.socket.open(wsUrl(`/ws/term?${q}`), {
      frame: (buf) => this.onFrame(buf),
      message: (msg) => {
        switch (msg.t) {
          case 'hello':
            this.raw = msg.raw === true;
            this.programMouse = false;
            this.term.options.scrollback = this.raw ? RAW_SCROLLBACK : 0;
            break;
          case 'modes':
            this.programMouse = msg.mouse === true;
            break;
          case 'live':
            gotLive = true;
            this.socket.up();
            record('term_live', { mode: msg.mode, ms: Math.round(performance.now() - t0) });
            this.status.value = {
              ...this.status.value,
              ownership: msg.mode === 'control' ? 'controlling' : 'watching',
              watchReason: msg.mode === 'control' ? null : this.status.value.watchReason || (this.opts.mode === 'observe' ? 'peek' : 'chosen'),
              liveAt: Date.now(),
              width: msg.width,
              height: msg.height,
              message: null,
            };
            break;
          case 'images':
            this.images.add(msg.images);
            break;
          case 'closed':
            this.onClosed(msg.category, msg.reason);
            break;
          case 'input_rejected':
            if (msg.reason === 'connecting' || msg.reason === 'not_controlling' || msg.reason === 'watching') this.opts.onNotice('Not sent — this stream isn’t under your control right now.');
            else if (msg.reason !== 'invalid') this.opts.onNotice(`${TheHost()} didn’t accept that input.`);
            break;
        }
      },
      lost: (code) => {
        if (code === 4401) {
          this.status.value = { ...this.status.value, ownership: 'error', message: 'This device was signed out of Briardr.' };
          return;
        }
        if (code === 4400) {
          this.status.value = { ...this.status.value, ownership: 'error', message: `Briardr on ${theHost()} was updated. Reload to continue.` };
          return;
        }
        const o = this.status.value.ownership;
        if (o === 'gone' || o === 'idle' || o === 'error') return;
        // Network loss or a dead connection (code null): retry with backoff in the same mode, never with takeover.
        record('term_drop', { live: gotLive, code });
        this.scheduleReconnect();
      },
    });
  }

  private scheduleReconnect() {
    const delay = this.socket.retry();
    this.status.value = { ...this.status.value, ownership: 'reconnecting', retryAt: Date.now() + delay, message: navigator.onLine ? `Reconnecting to ${theHost()}…` : 'This device is offline.' };
  }

  retryNow() {
    this.socket.retryNow();
  }

  private onClosed(category: CloseCategory, reason: string) {
    record('term_closed', { category });
    const s = this.status.value;
    if (category === 'busy') {
      // Another client controls this pane. Don't take it; show it read-only instead.
      this.status.value = { ...s, ownership: 'connecting', watchReason: 'busy', message: reason };
      this.connect('observe', false);
      this.status.value = { ...this.status.value, watchReason: 'busy', message: reason };
      return;
    }
    if (category === 'taken_over') {
      this.status.value = { ...s, ownership: 'connecting', watchReason: 'taken_over', message: reason };
      this.connect('observe', false);
      this.status.value = { ...this.status.value, watchReason: 'taken_over', message: reason };
      return;
    }
    if (category === 'released') {
      this.status.value = { ...s, ownership: 'idle', message: reason };
      return;
    }
    if (category === 'pane_gone') {
      this.status.value = { ...s, ownership: 'gone', message: reason };
      this.socket.close();
      return;
    }
  }

  /** Hand control back to the Mac (pane returns to its Mac size) and keep watching. */
  async handBack() {
    if (this.status.value.ownership !== 'controlling') return;
    this.send({ t: 'release' });
    record('term_hand_back', {});
    // Watch once the pane is back: the server says `released` and closes this connection then.
    const gen = this.generation.value;
    await this.socket.ended(RELEASE_WAIT);
    if (gen !== this.generation.value) return; // left, or connected again meanwhile
    this.status.value = { ...this.status.value, watchReason: 'released' };
    this.connect('observe', false);
    this.status.value = { ...this.status.value, watchReason: 'released' };
  }

  /** Release and detach (locking, backgrounding). */
  suspend(reason: string, save = true) {
    if (this.status.value.ownership === 'controlling') this.send({ t: 'release' });
    record('term_suspend', { reason });
    this.endSelection();
    if (save) this.saveNow();
    this.generation.value++;
    this.socket.close();
    this.status.value = { ...this.status.value, ownership: 'idle', retryAt: null };
  }

  /**
   * The view closes (leaving the stream, closing Peek): release control at once, and save the screen
   * and free xterm after the next screen has painted. Those take several milliseconds, which the
   * screen the user goes to shouldn't wait for.
   */
  dispose() {
    if (this.disposed) return;
    this.suspend('leave', false);
    this.disposed = true;
    let freed = false;
    const free = () => {
      if (freed) return;
      freed = true;
      if (this.saveTimer) clearTimeout(this.saveTimer);
      if (this.resizeTimer) clearTimeout(this.resizeTimer);
      this.saveNow();
      this.socket.dispose();
      this.themeOff();
      this.resizeObs?.disconnect();
      this.images.dispose();
      this.webgl?.dispose();
      this.term.dispose();
    };
    requestAnimationFrame(() => setTimeout(free));
    setTimeout(free, 1000); // no animation frames while the page is hidden
  }

  /** Keeps the screen as it is until `releaseOutput`, so text doesn't move while it's being selected. */
  holdOutput() {
    this.held ??= [];
  }

  /** Shows the output held back, in order. */
  releaseOutput() {
    const held = this.held;
    this.held = null;
    this.heldBytes = 0;
    this.paused.value = false;
    for (const buf of held ?? []) this.show(buf);
  }

  private endSelection() {
    if (this.term.hasSelection()) this.term.clearSelection();
    this.releaseOutput();
  }

  private onFrame(buf: Uint8Array) {
    if (buf[0] !== 1 || buf.length < 10) return;
    if (!this.held) return this.show(buf);
    this.held.push(buf);
    this.heldBytes += buf.length;
    this.paused.value = true;
    if (this.heldBytes > MAX_HELD_BYTES) this.endSelection();
  }

  private show(buf: Uint8Array) {
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const width = dv.getUint16(6);
    const height = dv.getUint16(8);
    if (width && height && (width !== this.term.cols || height !== this.term.rows)) this.term.resize(width, height);
    this.term.write(buf.subarray(10));
    const s = this.status.value;
    if (s.width !== width || s.height !== height || !s.liveAt || Date.now() - s.liveAt > 1000)
      this.status.value = { ...s, width, height, liveAt: Date.now(), cachedAt: null };
    this.scheduleSave();
  }

  // ---------- input (only while controlling; never queued) ----------

  get canInput(): boolean {
    return this.status.value.ownership === 'controlling' && this.socket.isOpen;
  }

  private send(msg: TermRequest): boolean {
    if (!this.socket.send(msg)) return false;
    if (msg.t === 'input') lastInput = Date.now();
    return true;
  }

  /** Send keystrokes/text. Returns false (and nothing is sent or kept) if not controlling. */
  input(out: Outgoing): boolean {
    if (!this.canInput) {
      this.opts.onNotice(this.status.value.ownership === 'watching' ? 'You’re watching. Take control to type.' : `Not sent — not connected to ${theHost()}.`);
      return false;
    }
    this.endSelection();
    this.followOutput();
    return this.send({ t: 'input', id: ++this.inputId, ...out });
  }

  /** Insert text as one paste. Never followed by Enter. */
  paste(text: string, bracketed: boolean, generation?: number): boolean {
    if (generation !== undefined && generation !== this.generation.value) {
      this.opts.onNotice(`Not inserted: the connection to ${theHost()} changed since you picked it.`);
      return false;
    }
    if (!this.canInput) {
      this.opts.onNotice('Not inserted — you aren’t controlling this stream.');
      return false;
    }
    this.endSelection();
    this.followOutput();
    return this.send({ t: 'input', id: ++this.inputId, paste: { text, bracketed } });
  }

  /** Typing shows the end of the output again, as in a terminal. */
  private followOutput() {
    if (this.raw) this.term.scrollToBottom();
  }

  /** The terminal's reply to a query: only the program's own output asks (herdr-core). */
  private onReply(data: string) {
    if (this.raw && this.canInput) this.send({ t: 'reply', data });
  }

  /** Scrolling moves through this terminal's own history, not the program or Herdr's. */
  get scrollsHere(): boolean {
    return this.raw && !this.programMouse && this.term.buffer.active.type === 'normal';
  }

  /**
   * One scroll-wheel event per row crossed, anchored at the gesture's starting cell. A herdr-core
   * stream's history is this terminal's own, so it scrolls here unless the program takes the scroll.
   */
  scroll(direction: 'up' | 'down', col: number, row: number): boolean {
    if (this.scrollsHere) {
      this.term.scrollLines(direction === 'up' ? -1 : 1);
      return true;
    }
    if (!this.canInput) return false; // gestures while connecting are discarded, never replayed
    return this.send({ t: 'scroll', direction, column: col, row });
  }

  /** One mouse event at a cell. Herdr encodes it for the program's mouse mode, and drops it if the program didn't ask for the mouse. */
  mouse(action: 'down' | 'up' | 'drag' | 'move', button: 'left' | 'middle', col: number, row: number, modifiers: number): boolean {
    if (!this.canInput) return false; // like a gesture: discarded while connecting, never replayed
    return this.send({ t: 'mouse', action, button, column: col, row, modifiers });
  }

  private onTyped(data: string) {
    if (this.opts.mode === 'observe') return;
    // Keyboard Return (on-screen) is a line feed; the key bar's Enter is a carriage return.
    if (data === '\r') return void this.input({ text: '\n' });
    const m = activeMods();
    if (m.length) {
      this.input(applyModsToText(data, m));
      consumeMods();
      return;
    }
    this.input({ text: data });
  }

  private onKey(e: KeyboardEvent): boolean {
    if (this.opts.mode === 'observe') return false;
    if (e.type !== 'keydown') return e.type === 'keypress' ? true : false;
    if (e.isComposing || e.key === 'Process' || e.key === 'Unidentified') return true;
    if (e.metaKey) return false; // Command is not sent; let the browser handle ⌘C/⌘V etc.
    const hardware = isHardwareKeyEvent(e);
    // Hardware Return submits like a real terminal; on-screen Return stays a line feed (via onData).
    if (e.key === 'Enter' && !hardware && !e.shiftKey) return true;
    const out = fromKeyEvent(e, activeMods());
    if (!out) return true; // printable text → onData
    e.preventDefault();
    this.input(out);
    consumeMods();
    return false;
  }

  private onCopyEvent(e: ClipboardEvent) {
    if (!e.clipboardData || !this.term.hasSelection()) return;
    e.clipboardData.setData('text/plain', selectedText(this.term));
    e.preventDefault();
    e.stopPropagation();
  }

  private onPasteEvent(e: ClipboardEvent) {
    // Keep pastes explicit: text goes through as a single paste (never submitted); images and files
    // are offered to the review flow by the stream screen.
    e.preventDefault();
    e.stopPropagation();
    const file = Array.from(e.clipboardData?.items ?? []).find((it) => it.kind === 'file')?.getAsFile();
    const text = e.clipboardData?.getData('text/plain');
    if (file) this.onPaste?.({ file });
    else if (text) this.onPaste?.({ text });
  }
}

/** Heuristic: a keydown while the on-screen keyboard isn't showing came from a hardware keyboard. */
export function isHardwareKeyEvent(_e: KeyboardEvent): boolean {
  if (!('ontouchstart' in window)) return true;
  if (!window.visualViewport) return false;
  return viewportInset() < 120;
}
