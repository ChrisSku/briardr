// Files named in terminal text: `src/main.rs:12:5`, `./README.md`, `/abs/path (line 3)`, a diff's `b/src/x.ts`.
// Much that looks like a path isn't one, so what's found here is only a candidate: the server says which name a
// file or folder in the stream's folder (`POST /api/streams/:id/files/locate`), and only those become links.
import type { Terminal } from '@xterm/xterm';
import { logicalLineAt, urlsIn, type CellRange } from './links.ts';

/** A file or folder of the stream's that its terminal names. */
export interface TerminalFile {
  /** Relative to the stream's folder; empty for the folder itself. */
  path: string;
  dir: boolean;
  /** 1-based, when the text says which. */
  line?: number;
}

/** What the server says a path names. */
export type Located = Pick<TerminalFile, 'path' | 'dir'>;

export interface PathText {
  /** Offsets in the text, with the line number after the path. */
  start: number;
  end: number;
  path: string;
  line?: number;
}

/** The most paths looked for in a line, and asked about at once (MAX_LOCATE on the server). */
const MAX_PATHS = 32;
const C = String.raw`[\p{L}\p{N}\p{M}_@.+~$-]`;
// Brackets only as a folder's or a file's own name, as in `app/(group)/[id]/page.tsx`: elsewhere they are
// around the path, as in `Update(src/main.rs)`.
const PATH_RE = new RegExp(String.raw`(?<![\p{L}\p{N}_/\\])(?:/|${C})(?:${C}|/|(?<=/)\(${C}+\)|(?<=/)\[+${C}+\]+)*`, 'gu');
const LINE_RE = /^(?::(\d+)(?::\d+)?|\((\d+)(?:[,:]\d+)?\)|#L(\d+)|["'`]?,? \(?line (\d+)\)?)/;

/** The paths `text` may name, outside its web links: words with a slash, or a dot before a letter. */
export function pathsIn(text: string): PathText[] {
  const links = urlsIn(text).map(({ index, url }) => ({ start: index, end: index + url.length }));
  const out: PathText[] = [];
  for (const m of text.matchAll(PATH_RE)) {
    const path = m[0].replace(/(?<=[^./])\.+$/, ''); // the end of a sentence
    const start = m.index;
    let end = start + path.length;
    if (!/[^./~]/.test(path) || !/\/|\.\p{L}/u.test(path) || links.some((l) => start < l.end && end > l.start)) continue;
    const n = LINE_RE.exec(text.slice(end));
    const line = n && Number(n.slice(1).find(Boolean));
    if (n) end += n[0].length;
    out.push({ start, end, path, ...(line ? { line } : {}) });
    if (out.length === MAX_PATHS) break;
  }
  return out;
}

/** The path and line of a `file:` link (programs give them to the files they name), null for another link. */
export function fileUrl(url: string): { path: string; line?: number } | null {
  try {
    const u = new URL(url);
    if (u.protocol !== 'file:') return null;
    const line = Number(/^#L?(\d+)/.exec(u.hash)?.[1]);
    return { path: decodeURIComponent(u.pathname), ...(line ? { line } : {}) };
  } catch {
    return null;
  }
}

export interface FileSource {
  /** Files can be opened now: something shows them, and they are on this host. */
  enabled(): boolean;
  /** What each path names, in order. */
  locate(paths: string[]): Promise<(Located | null)[]>;
}

/** A file's name on the screen: the text, the cells of the buffer it's on, and what it names. */
export interface FileLink {
  text: string;
  range: CellRange;
  file: TerminalFile;
}

/** A name that may be a file's, and where it is. */
type Name = PathText & Pick<FileLink, 'text' | 'range'>;

/** How long the server's answer holds: agents make the files they name, so a missing one is asked for again soon. */
const KEEP_MS = { found: 30_000, missing: 3_000 };
const MAX_KEPT = 500;

export class TerminalFiles {
  #term: Terminal;
  #source: FileSource;
  #answers = new Map<string, { found: Located | null; until: number }>();

  constructor(term: Terminal, source: FileSource) {
    this.#term = term;
    this.#source = source;
  }

  /** The files the logical line at a row of the buffer names. Asks the server about those it hasn't lately. */
  async on(row: number): Promise<FileLink[]> {
    const names = this.#names(row);
    if (await this.#ask(names.map((n) => n.path))) return this.#links(names);
    return [];
  }

  /** The file named at a cell of the buffer, if the server already said so. */
  known(col: number, row: number): FileLink | null {
    return this.#at(this.#links(this.#names(row)), col, row);
  }

  /** The file named at a cell of the buffer; null right away where the text can't name one. */
  at(col: number, row: number): Promise<FileLink | null> | null {
    const name = this.#at(this.#names(row), col, row);
    return name && this.#ask([name.path]).then((ok) => (ok ? (this.#links([name])[0] ?? null) : null));
  }

  #names(row: number): Name[] {
    if (!this.#source.enabled()) return [];
    const l = logicalLineAt(this.#term, row);
    const first = l.firstRow * l.cols;
    return pathsIn(l.text).map((p) => ({ ...p, text: l.text.slice(p.start, p.end), range: { start: first + l.cells[p.start], end: first + l.cells[p.end] } }));
  }

  #at<T extends { range: CellRange }>(list: T[], col: number, row: number): T | null {
    const cell = row * this.#term.cols + col;
    return list.find(({ range }) => cell >= range.start && cell < range.end) ?? null;
  }

  #links(names: Name[]): FileLink[] {
    return names.flatMap(({ text, range, path, line }) => {
      const found = this.#answers.get(path)?.found;
      return found ? [{ text, range, file: { ...found, ...(line && !found.dir ? { line } : {}) } }] : [];
    });
  }

  /** Makes sure there are answers for these paths; false when the server can't be asked. */
  async #ask(paths: string[]): Promise<boolean> {
    const now = Date.now();
    const ask = [...new Set(paths)].filter((p) => !((this.#answers.get(p)?.until ?? 0) > now));
    if (!ask.length) return true;
    try {
      const found = await this.#source.locate(ask);
      ask.forEach((p, i) => {
        this.#answers.delete(p); // the newest last
        this.#answers.set(p, { found: found[i] ?? null, until: now + (found[i] ? KEEP_MS.found : KEEP_MS.missing) });
      });
      for (const p of this.#answers.keys()) {
        if (this.#answers.size <= MAX_KEPT) break;
        this.#answers.delete(p);
      }
      return true;
    } catch {
      return false;
    }
  }
}

/** Underlines the files a line names under the mouse, and opens the one clicked. */
export function registerFileLinks(term: Terminal, files: TerminalFiles, open: (file: TerminalFile) => void) {
  return term.registerLinkProvider({
    provideLinks(y, callback) {
      const cell = (at: number) => ({ x: (at % term.cols) + 1, y: Math.floor(at / term.cols) + 1 });
      void files.on(y - 1).then((found) =>
        callback(
          found.length
            ? found.map(({ text, range, file }) => ({
                text,
                range: { start: cell(range.start), end: cell(range.end - 1) },
                // A drag that starts and ends on the name selected text in it.
                activate: () => void (term.hasSelection() || open(file)),
              }))
            : undefined,
        ),
      );
    },
  });
}
