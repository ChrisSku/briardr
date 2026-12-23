// Links in terminal text: found in a logical line (rows joined where text runs on past the last column, as Herdr's
// rendered screens rarely carry xterm's wrap flag), and told apart as Preview, web or other links. The terminal
// here has only the public buffer API that links.ts reads, with no OSC 8 hyperlinks in its cells.
import assert from 'node:assert/strict';
import { test } from 'bun:test';
import type { ILink, ILinkProvider, Terminal } from '@xterm/xterm';
import { continues, isLocalhostUrl, isWebUrl, lineRange, linkAt, linksInLogicalLine, logicalLineAt, registerLinkProvider, screenSelection, selectedText, wordAround, wordRange } from '../web/src/terminal/links.ts';

/** A row's cells, as xterm has them: an emoji or a CJK character takes two, the second without characters. */
function line(text: string, cols: number, isWrapped = false) {
  const cells = Array.from(text).flatMap((c) => (/\p{Emoji_Presentation}|\p{Script=Han}/u.test(c) ? [[c, 2], ['', 0]] : [[c, 1]])) as [string, number][];
  while (cells.length < cols) cells.push(['', 1]);
  return {
    isWrapped,
    translateToString(trimRight: boolean, start = 0, end = cols) {
      const s = cells.slice(start, end).map(([c, w]) => c || (w ? ' ' : '')).join('');
      return trimRight ? s.trimEnd() : s;
    },
    getCell: (x: number) => cells[x] && { getChars: () => cells[x][0], getWidth: () => cells[x][1] },
  };
}

/** A terminal `cols` wide showing `rows`; the rows in `wrapped` have xterm's wrap flag. */
function screen(cols: number, rows: string[], wrapped: number[] = []) {
  const lines = rows.map((text, r) => line(text, cols, wrapped.includes(r)));
  let provider: ILinkProvider | undefined;
  let selected = false;
  const term = {
    cols,
    buffer: { active: { getLine: (r: number) => lines[r] } },
    hasSelection: () => selected,
    registerLinkProvider(p: ILinkProvider) {
      provider = p;
      return { dispose() {} };
    },
  } as unknown as Terminal;
  return { term, provider: () => provider!, select: (on: boolean) => (selected = on) };
}

// One URL over three full rows, ten columns wide, between two rows of other text.
const URL = 'https://example.com/a/b';
const wrappedUrl = () => screen(10, ['$ ls', 'go ' + URL.slice(0, 7), URL.slice(7, 17), URL.slice(17) + ' ok', '$']);

test('a row filled to its last column continues onto a next row that starts with text', () => {
  const { term } = wrappedUrl();
  assert.equal(continues(term, 0), false, 'ends before the last column');
  assert.equal(continues(term, 1), true);
  assert.equal(continues(term, 2), true);
  assert.equal(continues(term, 3), false);
  assert.equal(continues(term, 4), false, 'the last row');
  assert.equal(continues(screen(4, ['abcd', ' efg']).term, 0), false, 'the next row starts with a space');
  assert.equal(continues(screen(4, ['ab', 'cd'], [1]).term, 0), true, 'xterm’s wrap flag');
});

test('a logical line joins the rows around any of its rows', () => {
  const { term } = wrappedUrl();
  for (const row of [1, 2, 3]) {
    const l = logicalLineAt(term, row);
    assert.deepEqual([l.firstRow, l.rows, l.cols], [1, [1, 2, 3], 10]);
    assert.equal(l.text.trimEnd(), 'go ' + URL + ' ok');
  }
  assert.deepEqual(logicalLineAt(term, 0).rows, [0]);
});

const urls = (text: string) => linksInLogicalLine(logicalLineAt(screen(200, [text]).term, 0)).map((k) => k.url);

test('links in a logical line, with their cells; trailing punctuation and the brackets around a link stay out', () => {
  assert.deepEqual(urls('see https://example.com/a. (http://localhost:5173/x) "https://e.org/q?a=1"'), ['https://example.com/a', 'http://localhost:5173/x', 'https://e.org/q?a=1']);
  assert.deepEqual(urls('ftp://example.com mailto:a@b.c example.com'), []);
  const [k] = linksInLogicalLine(logicalLineAt(wrappedUrl().term, 2));
  assert.deepEqual(k, { url: URL, start: { x: 3, y: 1 }, end: { x: 6, y: 3 } });
});

test('a link keeps a closing bracket that closes one opened in it, and ends before one that closes the text around it', () => {
  const rust = 'https://en.wikipedia.org/wiki/Rust_(programming_language)';
  assert.deepEqual(urls(rust), [rust]);
  assert.deepEqual(urls(`(see ${rust})`), [rust]);
  assert.deepEqual(urls(`see ${rust}.`), [rust]);
  assert.deepEqual(urls(`(see ${rust}).`), [rust]);
  assert.deepEqual(urls(`(see ${rust}.)`), [rust]);
  assert.deepEqual(urls('(see https://x.y)'), ['https://x.y']);
  assert.deepEqual(urls('[docs](https://x.y/a_(b)_c)'), ['https://x.y/a_(b)_c'], 'a Markdown link');
  assert.deepEqual(urls('[https://x.y/a[1]]'), ['https://x.y/a[1]']);
  assert.deepEqual(urls('{https://x.y/{id}}'), ['https://x.y/{id}']);
  assert.deepEqual(urls('at http://[::1]:5173/ and http://[::1]'), ['http://[::1]:5173/', 'http://[::1]']);
  assert.deepEqual(urls('https://x.y/a)b'), ['https://x.y/a)b'], 'only a closing bracket at the end is left out');
  assert.deepEqual(urls('(https://).'), [], 'nothing after the scheme');
});

test('a link is found from any of its cells, on any of its rows', () => {
  const { term } = wrappedUrl();
  assert.equal(linkAt(term, 3, 1), URL, 'its first cell');
  assert.equal(linkAt(term, 0, 2), URL);
  assert.equal(linkAt(term, 5, 3), URL, 'its last cell');
  assert.equal(linkAt(term, 6, 3), null, 'just after it');
  assert.equal(linkAt(term, 1, 1), null);
  assert.equal(linkAt(term, 0, 0), null);
});

test('the link provider gives xterm each row’s part of a link, in its 1-based cells', () => {
  const { term, provider, select } = wrappedUrl();
  const opened: string[] = [];
  registerLinkProvider(term, (url) => opened.push(url));
  const linksOn = (y: number) => {
    let found: ILink[] | undefined;
    provider().provideLinks(y, (links) => (found = links));
    return found;
  };
  for (const y of [2, 3, 4]) assert.deepEqual(linksOn(y)?.map((k) => [k.range, k.text]), [[{ start: { x: 4, y: 2 }, end: { x: 6, y: 4 } }, URL]]);
  assert.equal(linksOn(1), undefined);
  assert.equal(linksOn(5), undefined);
  linksOn(3)![0].activate({} as MouseEvent, URL);
  assert.deepEqual(opened, [URL]);
  select(true);
  linksOn(3)![0].activate({} as MouseEvent, URL);
  assert.deepEqual(opened, [URL], 'a drag that selected text in the link doesn’t open it');
});

test('a link after wide characters is at its own cells', () => {
  const { term, provider } = screen(40, ['✅ 完了 https://e.org/a ok']);
  assert.equal(linkAt(term, 7, 0), null, 'the space before it');
  assert.equal(linkAt(term, 8, 0), 'https://e.org/a');
  assert.equal(linkAt(term, 22, 0), 'https://e.org/a', 'its last cell');
  assert.equal(linkAt(term, 23, 0), null);
  registerLinkProvider(term, () => {});
  provider().provideLinks(1, (links) => assert.deepEqual(links?.map((k) => k.range), [{ start: { x: 9, y: 1 }, end: { x: 23, y: 1 } }]));
});

test('the word at a cell, as cells of the buffer: over wrapped rows, after wide characters, or the nearest one', () => {
  const { term } = screen(10, ['ls ✅ done', '', 'go abcdefg', 'hij (x)', '   ab', '│ word │']);
  const at = (row: number, col: number) => {
    const r = wordRange(term, col, row);
    return r && [r.start, r.end];
  };
  assert.deepEqual(at(0, 7), [6, 10]);
  assert.deepEqual([at(0, 3), at(0, 4)], [[3, 5], [3, 5]], 'either half of a wide character');
  assert.equal(at(1, 4), null, 'a blank row');
  assert.deepEqual([at(2, 5), at(3, 1)], [[23, 33], [23, 33]], 'a word over two rows, from either');
  assert.deepEqual(at(3, 9), [35, 36], 'after the text, its last word');
  assert.deepEqual(at(3, 4), [34, 35], 'a bracket before a word is no part of it');
  assert.deepEqual(at(4, 0), [43, 45], 'before the text');
  assert.deepEqual(at(5, 3), [52, 56], 'without the box around it');
});

test('the line at a row: its text over the rows it wraps onto, without the space around it', () => {
  const { term } = screen(10, ['  go abcde', 'fgh ok', '']);
  assert.deepEqual(lineRange(term, 1), { start: 2, end: 16 });
  assert.deepEqual(lineRange(term, 0), lineRange(term, 1));
  assert.equal(lineRange(term, 2), null);
});

test('a link that ends at the last column ends there, not at the start of the next row', () => {
  const { term, provider } = screen(10, ['x https://', 'e.com/abcd', '"ok"']);
  registerLinkProvider(term, () => {});
  const rangesOn = (y: number) => {
    let found: ILink[] | undefined;
    provider().provideLinks(y, (links) => (found = links));
    return found?.map((k) => k.range);
  };
  for (const y of [1, 2]) assert.deepEqual(rangesOn(y), [{ start: { x: 3, y: 1 }, end: { x: 10, y: 2 } }]);
  assert.equal(rangesOn(3), undefined, 'the row after it, in the same logical line');
});

test('localhost links are Preview’s', () => {
  for (const url of ['http://localhost:3000/', 'https://localhost', 'http://127.0.0.1:8080/x', 'http://0.0.0.0:5173', 'http://[::1]:5173/'])
    assert.equal(isLocalhostUrl(url), true, url);
  for (const url of ['https://example.com', 'http://localhost.example.com', 'http://127.0.0.2', 'ftp://localhost/', 'localhost:3000', 'not a url'])
    assert.equal(isLocalhostUrl(url), false, url);
});

test('web and mail links open in the browser; other schemes don’t', () => {
  for (const url of ['https://example.com', 'http://localhost:3000', 'mailto:someone@example.com']) assert.equal(isWebUrl(url), true, url);
  for (const url of ['javascript:alert(1)', 'file:///etc/hosts', 'data:text/html,x', 'ssh://host', 'example.com']) assert.equal(isWebUrl(url), false, url);
});

test('the word around a character: a whole URL, or text between spaces, quotes and brackets', () => {
  const pick = (text: string, offset: number) => {
    const { start, end } = wordAround(text, offset);
    return text.slice(start, end);
  };
  assert.equal(pick('see https://example.com/a?b=1. ok', 10), 'https://example.com/a?b=1');
  assert.equal(pick('(see https://e.org/Rust_(language)) ok', 10), 'https://e.org/Rust_(language)');
  assert.equal(pick('git commit -m "fix it"', 6), 'commit');
  assert.equal(pick('git commit -m "fix it"', 16), 'fix');
  assert.equal(pick('open(src/main.ts:12)', 9), 'src/main.ts:12');
  assert.equal(pick('a  b', 2), '', 'between two spaces');
});

test('selected text comes without the spaces that fill its rows', () => {
  const text = (s: string) => selectedText({ getSelection: () => s });
  assert.equal(text('  one   \ntwo\n    \nthree '), '  one\ntwo\n\nthree');
  assert.equal(text('   '), '   ', 'spaces selected alone');
});

test('Select Text copies the visible rows, without trailing spaces, and selects the word at the cell touched', () => {
  // Scrolled back by one row: the history's first row isn't on the screen.
  const history = ['old', '$ echo alpha bravo   ', 'alpha bravo', '$ open https://example.com/x   '];
  const term = {
    cols: 40,
    rows: 3,
    buffer: { active: { viewportY: 1, getLine: (r: number) => history[r] !== undefined && line(history[r], 40) } },
  } as unknown as Terminal;
  const pick = (row: number, col: number) => {
    const { text, start, end } = screenSelection(term, row, col);
    assert.equal(text, '$ echo alpha bravo\nalpha bravo\n$ open https://example.com/x');
    return text.slice(start, end);
  };
  assert.equal(pick(0, 8), 'alpha', 'on the first row');
  assert.equal(pick(1, 7), 'bravo', 'on a later row');
  assert.equal(pick(2, 12), 'https://example.com/x', 'a link whole');
  assert.equal(pick(1, 30), 'bravo', 'past the end of a row, its last word');
});
