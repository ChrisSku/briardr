// Selecting text on the terminal with a finger, as in the device's own text: a hold selects the word (or
// link) under it, going on dragging takes in more words, and then each end has a handle to drag and a bubble
// over it says what to do with the text (SelectionBubble.svelte). The selection is xterm's own, which draws
// it and gives its text; the mouse uses that directly (mouse.ts).
//
// The terminal's output waits meanwhile (the controller's `holdOutput`), so the text stays under the finger
// and what's copied is what was selected. Whatever clears xterm's selection (typing, a new connection, the
// mouse) ends all this and shows the output.
//
// Ends are cells of the buffer counted from its first (`row * cols + col`), so a selection keeps its place
// while the history scrolls.
import type { TerminalController } from '../../../terminal/controller.ts';
import { lineRange, selectedText, wordRange, type CellRange } from '../../../terminal/links.ts';
import type { Cell, Drag } from './touch.ts';

/** How often a finger past the top or bottom scrolls the history a row, in ms. */
const SCROLL_MS = 60;

/** The end that stays and the one that moves; either can come first. */
export interface Ends {
  fixed: number;
  moving: number;
}

/** The ends after a finger that began on the words in `from` reaches those in `to`: both, and all between. */
export function spanning(from: CellRange, to: CellRange): Ends {
  return to.start < from.start ? { fixed: from.end, moving: to.start } : { fixed: from.start, moving: Math.max(from.end, to.end) };
}

/** The end nearest to a point, given in cells from the screen's corner: between two characters, in the row
 *  the point is in. */
export function endAt(x: number, y: number, cols: number, rows: number): number {
  const clamp = (n: number, max: number) => Math.max(0, Math.min(max, n));
  return clamp(Math.floor(y), rows - 1) * cols + clamp(Math.round(x), cols);
}

export class TouchSelection {
  #ctl: TerminalController;
  #ends = $state.raw<Ends | null>(null);
  /** Bumped when the screen is drawn: its cells may have moved. */
  #drawn = $state(0);
  /** A finger is changing the selection. */
  dragging = $state(false);
  #selecting = false;
  #timer: ReturnType<typeof setInterval> | null = null;
  #subs: { dispose(): void }[];

  constructor(ctl: TerminalController) {
    this.#ctl = ctl;
    this.#subs = [
      ctl.term.onSelectionChange(() => this.#selecting || this.#end()),
      ctl.term.onRender(() => this.#ends && this.#drawn++),
    ];
  }

  get active(): boolean {
    return this.#ends !== null;
  }

  get text(): string {
    return this.#ends ? selectedText(this.#ctl.term) : '';
  }

  /** The cell of the screen the selection starts at. */
  get cell(): Cell {
    const { cols, buffer } = this.#ctl.term;
    const start = this.#ends ? Math.min(this.#ends.fixed, this.#ends.moving) : 0;
    return { col: start % cols, row: Math.max(0, Math.floor(start / cols) - buffer.active.viewportY) };
  }

  /** Selects the word at a cell of the screen. Returns what the finger drags from there, or null when there's
   *  no text in the row. */
  start({ col, row }: Cell): Drag | null {
    const top = this.#top;
    const word = wordRange(this.#ctl.term, col, top + row);
    if (!word) return null;
    this.#ctl.holdOutput();
    this.#select({ fixed: word.start, moving: word.end });
    return this.#drag((x, y) => {
      const at = this.#ctl.cellAt(x, y);
      const to = wordRange(this.#ctl.term, at.col, this.#top + at.row);
      if (to) this.#select(spanning(word, to));
    });
  }

  /** Drags one end (which can pass the other), keeping the distance from the finger at (x, y) to it. */
  dragEnd(which: keyof Ends, x: number, y: number): Drag | null {
    const ends = this.#ends;
    const from = this.place(which);
    if (!ends || !from) return null;
    const fixed = ends[which === 'fixed' ? 'moving' : 'fixed'];
    const [dx, dy] = [from.x - x, from.y + from.h / 2 - y];
    this.#ends = { fixed, moving: ends[which] };
    return this.#drag((px, py) => {
      const { left, top, w, h } = this.#ctl.grid();
      const { cols, rows } = this.#ctl.term;
      const moving = this.#top * cols + endAt((px + dx - left) / w, (py + dy - top) / h, cols, rows);
      if (moving !== fixed) this.#select({ fixed, moving });
    });
  }

  /** Takes in the whole of the lines the selection is in. */
  selectLines() {
    const { cols } = this.#ctl.term;
    const range = this.#range;
    const first = range && lineRange(this.#ctl.term, Math.floor(range.start / cols));
    const last = range && lineRange(this.#ctl.term, Math.floor((range.end - 1) / cols));
    if (range) this.#select({ fixed: Math.min(range.start, first?.start ?? range.start), moving: Math.max(range.end, last?.end ?? range.end) });
  }

  /** Selects all there is, with the history this terminal keeps. */
  selectAll() {
    const { term } = this.#ctl;
    const lines = Array.from({ length: term.buffer.active.length }, (_, row) => row).filter((row) => lineRange(term, row));
    if (lines.length) this.#select({ fixed: lines[0] * term.cols, moving: lineRange(term, lines.at(-1)!)!.end });
  }

  clear() {
    if (this.#ends) this.#ctl.term.clearSelection();
  }

  dispose() {
    this.clear();
    for (const s of this.#subs) s.dispose();
  }

  /** Where an end is, in client coordinates: the left edge of its cell and the row's height. Null while it's
   *  scrolled off the screen. Read in a component, it follows the screen. */
  place(which: keyof Ends): { x: number; y: number; h: number; first: boolean } | null {
    void this.#drawn;
    const ends = this.#ends;
    if (!ends) return null;
    const { cols, rows } = this.#ctl.term;
    const at = ends[which];
    const first = at === Math.min(ends.fixed, ends.moving);
    // The selection's last end is after its character: at a row's end, not the next one's start.
    const line = first ? Math.floor(at / cols) : Math.floor((at - 1) / cols);
    const row = line - this.#top;
    if (row < 0 || row >= rows) return null;
    const { left, top, w, h } = this.#ctl.grid();
    return { x: left + (at - line * cols) * w, y: top + row * h, h, first };
  }

  get #top(): number {
    return this.#ctl.term.buffer.active.viewportY;
  }

  get #range(): CellRange | null {
    const e = this.#ends;
    return e && { start: Math.min(e.fixed, e.moving), end: Math.max(e.fixed, e.moving) };
  }

  #select(ends: Ends) {
    this.#ends = ends;
    const { start, end } = this.#range!;
    const { cols } = this.#ctl.term;
    this.#selecting = true;
    this.#ctl.term.select(start % cols, Math.floor(start / cols), end - start);
    this.#selecting = false;
  }

  /** Follows the finger with `to`; held past the top or bottom, it scrolls the history. */
  #drag(to: (x: number, y: number) => void): Drag {
    this.dragging = true;
    return {
      move: (x, y) => {
        if (!this.#ends) return; // typing ended it
        this.#stopScrolling();
        to(x, y);
        const { top, h } = this.#ctl.grid();
        const past = y < top + h / 2 ? 'up' : y > top + (this.#ctl.term.rows - 0.5) * h ? 'down' : null;
        if (!past || !this.#ctl.scrollsHere) return;
        this.#timer = setInterval(() => {
          this.#ctl.scroll(past, 0, 0);
          to(x, y);
        }, SCROLL_MS);
      },
      end: () => {
        this.#stopScrolling();
        this.dragging = false;
      },
    };
  }

  #stopScrolling() {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
  }

  /** The selection is gone, or is the mouse's now. */
  #end() {
    if (!this.#ends) return;
    this.#stopScrolling();
    this.#ends = null;
    this.dragging = false;
    this.#ctl.releaseOutput();
  }
}
