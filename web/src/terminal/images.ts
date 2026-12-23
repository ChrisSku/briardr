// Images programs show in a herdr-core terminal with the kitty graphics protocol, as Claude Code does.
// xterm.js can't show them, so they are drawn on a canvas over it. The program fills an image's place with
// placeholder cells (kitty's "Unicode placeholders"): U+10EEEE in a colour that is the image's id, with
// combining marks that say which row and column of the image the cell shows. So images scroll, clip and go
// away with their cells. The server says which images there are (`images` on the terminal socket) and has
// their bytes (`/api/streams/:id/images/:version`); one is fetched when it's first on the screen.
import type { IBufferLine, Terminal } from '@xterm/xterm';
import type { TerminalImage } from '../protocol.ts';

const PLACEHOLDER = '\u{10EEEE}';
/** The marks for 0, 1, 2…, in code point order: kitty's rowcolumn-diacritics.txt, as ranges (hex). */
const MARKS = new Map(
  (
    '305 30d-30e 310 312 33d-33f 346 34a-34c 350-352 357 35b 363-36f 483-487 592-595 597-599 59c-5a1 5a8-5a9 5ab-5ac 5af 5c4 ' +
    '610-617 657-65b 65d-65e 6d6-6dc 6df-6e2 6e4 6e7-6e8 6eb-6ec 730 732-733 735-736 73a 73d 73f-741 743 745 747 749-74a ' +
    '7eb-7f1 7f3 816-819 81b-823 825-827 829-82d 951 953-954 f82-f83 f86-f87 135d-135f 17dd 193a 1a17 1a75-1a7c 1b6b 1b6d-1b73 ' +
    '1cd0-1cd2 1cda-1cdb 1ce0 1dc0-1dc1 1dc3-1dc9 1dcb-1dcc 1dd1-1de6 1dfe 20d0-20d1 20d4-20d7 20db-20dc 20e1 20e7 20e9 20f0 ' +
    '2cef-2cf1 2de0-2dff a66f a67c-a67d a6f0-a6f1 a8e0-a8f1 aab0 aab2-aab3 aab7-aab8 aabe-aabf aac1 fe20-fe26 10a0f 10a38 ' +
    '1d185-1d189 1d1aa-1d1ad 1d242-1d244'
  )
    .split(' ')
    .flatMap((range) => {
      const [from, to = from] = range.split('-').map((h) => parseInt(h, 16));
      return Array.from({ length: to - from + 1 }, (_, i) => from + i);
    })
    .map((mark, n) => [mark, n]),
);

/** Cells side by side that show one row of an image, from its column `col` on. */
export interface Run {
  x: number;
  length: number;
  id: number;
  row: number;
  col: number;
}

/** The run a cell may continue, with its colour and the id's highest byte. */
type Last = { run: Run; colour: number; high: number };
const follows = (last: Last | null, colour: number, row: number | undefined): last is Last =>
  last !== null && last.colour === colour && (row === undefined || row === last.run.row);

/** The runs of placeholder cells in a line. Marks left out follow from the cell before, as kitty says. */
export function placeholderRuns(line: Pick<IBufferLine, 'getCell' | 'translateToString' | 'length'>): Run[] {
  if (!line.translateToString().includes(PLACEHOLDER)) return [];
  const runs: Run[] = [];
  let last = null as Last | null;
  for (let x = 0; x < line.length; x++) {
    const cell = line.getCell(x);
    const chars = cell?.getChars() ?? '';
    if (!cell || !chars.startsWith(PLACEHOLDER)) {
      last = null;
      continue;
    }
    const colour = cell.isFgDefault() ? 0 : cell.getFgColor();
    const [row, col, high] = Array.from(chars).slice(1).map((c) => MARKS.get(c.codePointAt(0)!));
    const before = follows(last, colour, row) ? last : null;
    const next = before ? before.run.col + before.run.length : 0;
    // The third mark is the id's highest byte.
    const top: number = high ?? (before && (col === undefined || col === next) ? before.high : 0);
    const at = { row: row ?? before?.run.row ?? 0, col: col ?? next };
    if (before && at.col === next && top === before.high) {
      before.run.length++;
      continue;
    }
    const run: Run = { x, length: 1, id: colour + top * 2 ** 24, ...at };
    runs.push(run);
    last = { run, colour, high: top };
  }
  return runs;
}

/** Where a `width`×`height` image goes in a box: as large as fits, in the middle, as kitty places it. */
export function fitted(width: number, height: number, box: { w: number; h: number }): { x: number; y: number; w: number; h: number } {
  const k = Math.min(box.w / width, box.h / height);
  return { x: (box.w - width * k) / 2, y: (box.h - height * k) / 2, w: width * k, h: height * k };
}

/** A span of xterm's DOM renderer with nothing but placeholder cells. */
const ONLY_PLACEHOLDERS = new RegExp(`^(?:${PLACEHOLDER}\\p{M}*)+$`, 'u');

/** Images kept decoded that aren't on the screen, for scrolling back to them. */
const KEEP = 24;
const RETRY = 5000;

export class TerminalImages {
  private readonly term: Terminal;
  private readonly url: (version: string) => string;
  private known = new Map<number, TerminalImage>();
  /** By version, the last used at the end; null while one can't be loaded. */
  private loaded = new Map<string, HTMLImageElement | null>();
  private canvas: HTMLCanvasElement | null = null;
  private drawn = '';
  private retry: number | null = null;
  private off: { dispose(): void };
  /** The DOM renderer's rows (Peek, or no WebGL), and what watches them. */
  private rows: Element | null = null;
  private watcher = new MutationObserver((changes) => changes.forEach((c) => c.addedNodes.forEach((n) => this.widen(n))));
  private disposed = false;

  constructor(term: Terminal, url: (version: string) => string) {
    this.term = term;
    this.url = url;
    this.off = term.onRender(() => {
      this.watchRows();
      this.draw();
    });
  }

  /** The server's images: all there are, or those that changed. */
  add(images: TerminalImage[]) {
    for (const i of images) this.known.set(i.id, i);
    this.draw();
  }

  /** The address of the image shown in a cell of the screen. */
  at(col: number, row: number): string | null {
    const buffer = this.term.buffer.active;
    const line = buffer.getLine(buffer.viewportY + row);
    const run = line && placeholderRuns(line).find((r) => col >= r.x && col < r.x + r.length);
    const image = run && this.known.get(run.id);
    return image ? this.url(image.version) : null;
  }

  dispose() {
    this.disposed = true;
    this.off.dispose();
    this.watcher.disconnect();
    if (this.retry) clearTimeout(this.retry);
    this.canvas?.remove();
    this.loaded.clear();
  }

  private watchRows() {
    const rows = this.term.element?.querySelector('.xterm-rows') ?? null;
    if (rows === this.rows) return;
    this.rows = rows;
    this.watcher.disconnect();
    if (!rows) return;
    this.watcher.observe(rows, { childList: true, subtree: true });
    rows.querySelectorAll('span').forEach((span) => this.widen(span));
  }

  /** Gives placeholder cells their width: WebKit's fonts have none for them, which would pull the rest of
   *  the row to the left. The watcher runs before the row is painted. */
  private widen(node: Node) {
    if (!(node instanceof HTMLSpanElement) || !ONLY_PLACEHOLDERS.test(node.textContent)) return;
    const screen = node.closest<HTMLElement>('.xterm-screen');
    if (!screen) return;
    node.style.width = `${(node.textContent.split(PLACEHOLDER).length - 1) * (screen.offsetWidth / this.term.cols)}px`;
    node.textContent = '';
  }

  private load(version: string): HTMLImageElement | null {
    const have = this.loaded.get(version);
    if (have !== undefined) {
      this.loaded.delete(version);
      this.loaded.set(version, have);
      return have?.complete && have.naturalWidth ? have : null;
    }
    const img = new Image();
    this.loaded.set(version, img);
    img.onload = () => this.draw();
    img.onerror = () => {
      this.loaded.set(version, null);
      this.retry ??= window.setTimeout(() => {
        this.retry = null;
        for (const [v, i] of this.loaded) if (!i) this.loaded.delete(v);
        this.draw();
      }, RETRY);
    };
    img.src = this.url(version);
    return null;
  }

  private draw() {
    if (this.disposed || !this.known.size) return;
    const { term } = this;
    const screen = term.element?.querySelector<HTMLElement>('.xterm-screen');
    if (!screen) return;
    const buffer = term.buffer.active;
    // The cells of each image as placed: one image can be on the screen more than once.
    const places = new Map<string, { image: TerminalImage; x: number; y: number; runs: { x: number; y: number; length: number }[] }>();
    for (let y = 0; y < term.rows; y++) {
      const line = buffer.getLine(buffer.viewportY + y);
      if (!line) continue;
      for (const r of placeholderRuns(line)) {
        const image = this.known.get(r.id);
        if (!image?.cols || !image.rows) continue;
        const [left, top] = [r.x - r.col, y - r.row];
        const key = `${image.version}:${image.cols}x${image.rows}@${left},${top}`;
        const place = places.get(key) ?? { image, x: left, y: top, runs: [] };
        place.runs.push({ x: r.x, y, length: r.length });
        places.set(key, place);
      }
    }
    const width = screen.offsetWidth;
    const height = screen.offsetHeight;
    const ratio = window.devicePixelRatio || 1;
    const background = term.options.theme?.background ?? '#000';
    const shown = [...places].map(([key, p]) => ({ key, ...p, img: this.load(p.image.version) }));
    const drawn = shown.length ? JSON.stringify([width, height, ratio, background, shown.map((p) => [p.key, p.runs, !!p.img])]) : '';
    if (drawn === this.drawn) return; // most output leaves the images as they are
    this.drawn = drawn;
    for (const version of this.loaded.keys()) {
      if (this.loaded.size <= shown.length + KEEP) break;
      this.loaded.delete(version);
    }

    if (!this.canvas) {
      this.canvas = document.createElement('canvas');
      this.canvas.className = 'term-images';
      this.canvas.setAttribute('aria-hidden', 'true');
      screen.append(this.canvas);
    }
    const { canvas } = this;
    canvas.dataset.images = String(shown.filter((p) => p.img).length); // for automated UI checks
    canvas.hidden = !shown.length;
    canvas.width = shown.length ? Math.round(width * ratio) : 0; // also clears it
    canvas.height = shown.length ? Math.round(height * ratio) : 0;
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const cw = canvas.width / term.cols;
    const ch = canvas.height / term.rows;
    for (const p of shown) {
      ctx.save();
      ctx.beginPath();
      for (const r of p.runs) {
        // Whole pixels, so there is no seam between rows.
        const [x, y] = [Math.round(r.x * cw), Math.round(r.y * ch)];
        ctx.rect(x, y, Math.round((r.x + r.length) * cw) - x, Math.round((r.y + 1) * ch) - y);
      }
      ctx.clip();
      // Over the cells' own glyph, which some fonts draw as a box.
      ctx.fillStyle = background;
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      if (p.img) {
        const at = fitted(p.img.naturalWidth, p.img.naturalHeight, { w: p.image.cols * cw, h: p.image.rows * ch });
        ctx.drawImage(p.img, p.x * cw + at.x, p.y * ch + at.y, at.w, at.h);
      }
      ctx.restore();
    }
  }
}
