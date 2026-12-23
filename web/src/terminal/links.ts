// Link handling for terminal text: soft-wrapped URLs are joined, OSC 8 hyperlinks keep their real
// destination, localhost links open in Preview, other web links open in the system browser. Selecting text
// starts with a link, or the word, at the cell touched.
import type { IBufferLine, Terminal } from '@xterm/xterm';

const URL_RE = /\bhttps?:\/\/[^\s<>"'`]+/g;
const OPENS: Record<string, string> = { ')': '(', ']': '[', '}': '{' };

/**
 * The web links in text, with their offsets. A link ends before trailing punctuation, and before a closing
 * bracket that closes none opened in it: `(see https://e.org/a)`, but `https://e.org/Rust_(language)`.
 */
export function urlsIn(text: string): { index: number; url: string }[] {
  const out = [];
  for (const m of text.matchAll(URL_RE)) {
    let url = m[0];
    for (;;) {
      const c = url[url.length - 1];
      const open = OPENS[c];
      if (!'.,;:!?'.includes(c) && !(open && url.split(open).length < url.split(c).length)) break;
      url = url.slice(0, -1);
    }
    if (/:\/\/./.test(url)) out.push({ index: m.index!, url }); // not the scheme alone
  }
  return out;
}

/** A row's text and the column each of its characters starts at, with the row's end last: a wide character
 *  (an emoji, CJK) is one character on two cells, and one with combining marks is several on one. */
function rowText(line: IBufferLine, cols: number): { text: string; cells: number[] } {
  let text = '';
  const cells: number[] = [];
  for (let x = 0; x < cols; x++) {
    const cell = line.getCell(x);
    if (cell?.getWidth() === 0) continue; // a wide character's second half
    const chars = cell?.getChars() || ' ';
    for (let i = 0; i < chars.length; i++) cells.push(x);
    text += chars;
  }
  cells.push(cols);
  return { text, cells };
}

/** The character shown at a cell: the last one that starts at it or before. */
function charAt(cells: number[], cell: number): number {
  let i = cells.length - 2;
  while (i > 0 && cells[i] > cell) i--;
  while (i > 0 && cells[i - 1] === cells[i]) i--;
  return Math.max(0, i);
}

export interface LogicalLine {
  text: string;
  /** The cell each character of `text` starts at, counted from the first row's first, and the end's. */
  cells: number[];
  /** Buffer row of each logical-line segment start. */
  rows: number[];
  cols: number;
  firstRow: number;
}

/**
 * Does row `r + 1` continue row `r`? Herdr sends rendered screens (rows placed with cursor moves), so
 * xterm's wrap flag is usually missing. Like terminals without wrap information, treat a row whose
 * last column is filled as continuing onto a next row that starts with text.
 */
export function continues(term: Terminal, r: number): boolean {
  const buf = term.buffer.active;
  const cur = buf.getLine(r);
  const next = buf.getLine(r + 1);
  if (!cur || !next) return false;
  if (next.isWrapped) return true;
  const last = cur.translateToString(false, term.cols - 1, term.cols);
  const first = next.translateToString(false, 0, 1);
  return last.trim() !== '' && first.trim() !== '';
}

/** Join a buffer row with the wrapped rows around it into one logical line. */
export function logicalLineAt(term: Terminal, row: number): LogicalLine {
  const buf = term.buffer.active;
  let first = row;
  while (first > 0 && continues(term, first - 1)) first--;
  const rows: number[] = [];
  const cells: number[] = [];
  let text = '';
  let r = first;
  for (;;) {
    const line = buf.getLine(r);
    if (!line) break;
    const row = rowText(line, term.cols);
    for (const x of row.cells.slice(0, -1)) cells.push(rows.length * term.cols + x);
    rows.push(r);
    text += row.text;
    if (!continues(term, r)) break;
    r++;
  }
  cells.push(rows.length * term.cols);
  return { text, cells, rows, cols: term.cols, firstRow: first };
}

export interface FoundLink {
  url: string;
  /** Inclusive start / exclusive end as buffer [col,row] pairs. */
  start: { x: number; y: number };
  end: { x: number; y: number };
}

export function linksInLogicalLine(l: LogicalLine): FoundLink[] {
  const out: FoundLink[] = [];
  for (const { index, url } of urlsIn(l.text)) {
    const s = l.cells[index];
    const e = l.cells[index + url.length];
    out.push({
      url,
      start: { x: s % l.cols, y: l.firstRow + Math.floor(s / l.cols) },
      end: { x: e % l.cols, y: l.firstRow + Math.floor(e / l.cols) },
    });
  }
  return out;
}

/** OSC 8 hyperlink at a cell, via xterm internals (guarded: returns null if unavailable). Only the cell
 *  says whether it has a link: its line's extended attributes keep one after new text overwrites it. */
export function osc8At(term: Terminal, col: number, row: number): string | null {
  try {
    const id = (term.buffer.active.getLine(row)?.getCell(col) as any)?.extended?.urlId;
    return id ? ((term as any)._core._oscLinkService.getLinkData(id)?.uri ?? null) : null;
  } catch {
    return null;
  }
}

export function linkAt(term: Terminal, col: number, row: number): string | null {
  const osc = osc8At(term, col, row);
  if (osc) return osc;
  const l = logicalLineAt(term, row);
  const offset = (row - l.firstRow) * l.cols + col;
  for (const link of linksInLogicalLine(l)) {
    const s = (link.start.y - l.firstRow) * l.cols + link.start.x;
    const e = (link.end.y - l.firstRow) * l.cols + link.end.x;
    if (offset >= s && offset < e) return link.url;
  }
  return null;
}

export function isLocalhostUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return (u.protocol === 'http:' || u.protocol === 'https:') && ['localhost', '127.0.0.1', '0.0.0.0', '[::1]', '::1'].includes(u.hostname);
  } catch {
    return false;
  }
}

export function isWebUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:' || u.protocol === 'mailto:';
  } catch {
    return false;
  }
}

/** The word (or URL) around a character offset in a string. */
export function wordAround(text: string, offset: number): { start: number; end: number } {
  for (const { index, url } of urlsIn(text)) {
    if (offset >= index && offset < index + url.length) return { start: index, end: index + url.length };
  }
  const isWord = (c: string) => /[^\s"'`()[\]{}<>|,;\u2500-\u259f]/.test(c); // nor the lines of a box around it
  let s = offset;
  let e = offset;
  while (s > 0 && isWord(text[s - 1])) s--;
  while (e < text.length && isWord(text[e])) e++;
  return { start: s, end: Math.max(e, s) };
}

/** Cells of the buffer, from its first row's first cell on: `start` up to but not including `end`. */
export interface CellRange {
  start: number;
  end: number;
}

/** The word (or URL) at a cell of the buffer, over the rows it wraps onto: the nearest one in the row for a
 *  cell with no text, null for a blank row. */
export function wordRange(term: Terminal, col: number, row: number): CellRange | null {
  const l = logicalLineAt(term, row);
  const from = (row - l.firstRow) * l.cols;
  const inRow = (i: number) => i >= 0 && i < l.text.length && l.cells[i] >= from && l.cells[i] < from + l.cols;
  const at = charAt(l.cells, from + col);
  let i = at;
  while (inRow(i) && l.text[i] === ' ') i--;
  if (!inRow(i)) for (i = at; inRow(i) && l.text[i] === ' '; ) i++;
  if (!inRow(i)) return null;
  const { start, end } = wordAround(l.text, i);
  const first = l.firstRow * l.cols;
  // A bracket or a quote is no word: just that character.
  return { start: first + l.cells[end > start ? start : i], end: first + l.cells[end > start ? end : i + 1] };
}

/** The text of the logical line a cell of the buffer is in, without the space around it; null for a blank one. */
export function lineRange(term: Terminal, row: number): CellRange | null {
  const l = logicalLineAt(term, row);
  const start = l.text.search(/\S/);
  if (start < 0) return null;
  const first = l.firstRow * l.cols;
  return { start: first + l.cells[start], end: first + l.cells[l.text.trimEnd().length] };
}

/** The text selected, without the spaces that fill its rows: Herdr draws a row to its end, so xterm takes them
 *  for the program's text. */
export function selectedText(term: Pick<Terminal, 'getSelection'>): string {
  const text = term.getSelection();
  return text.replace(/[ \t]+$/gm, '') || text;
}

/** A frozen copy of the screen as text, for Select Text, with the word (or URL) at a visible cell selected:
 *  later output doesn't move the selection. */
export function screenSelection(term: Pick<Terminal, 'cols' | 'rows' | 'buffer'>, row: number, col: number): { text: string; start: number; end: number } {
  const buf = term.buffer.active;
  const lines: string[] = [];
  let offset = 0;
  for (let r = 0; r < term.rows; r++) {
    const line = buf.getLine(buf.viewportY + r);
    const s = line ? line.translateToString(true).trimEnd() : '';
    if (r === row) offset = lines.join('\n').length + (r ? 1 : 0) + Math.min(line ? charAt(rowText(line, term.cols).cells, col) : 0, s.length);
    lines.push(s);
  }
  const text = lines.join('\n');
  return { text, ...wordAround(text, offset) };
}

/** Register a link provider so wrapped URLs are underlined on hover and clickable with a pointer. */
export function registerLinkProvider(term: Terminal, activate: (url: string) => void) {
  return term.registerLinkProvider({
    provideLinks(y, callback) {
      const row = y - 1;
      const l = logicalLineAt(term, row);
      const links = linksInLogicalLine(l)
        .filter((k) => k.start.y <= row && (k.end.y > row || (k.end.y === row && k.end.x > 0)))
        .map((k) => ({
          range: { start: { x: k.start.x + 1, y: k.start.y + 1 }, end: { x: k.end.x === 0 ? l.cols : k.end.x, y: k.end.x === 0 ? k.end.y : k.end.y + 1 } },
          text: k.url,
          // A drag that starts and ends on the link selected text in it.
          activate: (_e: MouseEvent, text: string) => void (term.hasSelection() || activate(text)),
        }));
      callback(links.length ? links : undefined);
    },
  });
}
