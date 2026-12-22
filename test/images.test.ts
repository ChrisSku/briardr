// Images in terminal output (web/src/terminal/images.ts): which image, row and column each placeholder cell
// shows, and where an image goes in its cells.
import assert from 'node:assert/strict';
import { test } from 'bun:test';
import { fitted, placeholderRuns } from '../web/src/terminal/images.ts';

const P = '\u{10EEEE}';
/** kitty's marks for 0, 1, 2 and 3, and the last one, 296. */
const [M0, M1, M2, M3, M296] = ['\u0305', '\u030d', '\u030e', '\u0310', '\u{1d244}'];

/** A line of cells: the characters of each, in the colour `fg` (null: the default). */
function line(cells: string[], fg: number | null | (number | null)[]) {
  const colour = (x: number) => (Array.isArray(fg) ? fg[x]! : fg);
  return {
    length: cells.length,
    translateToString: () => cells.join(''),
    getCell: (x: number) => ({ getChars: () => cells[x], isFgDefault: () => colour(x) === null, getFgColor: () => colour(x) ?? -1 }) as any,
  };
}

test('cells name their image by colour, and its row and column by marks', () => {
  assert.deepEqual(placeholderRuns(line(['a', ' ', 'b'], 7)), []);
  assert.deepEqual(placeholderRuns(line(['│', P + M1 + M0, P + M1 + M1, P + M1 + M2, '│'], 0x59d939)), [{ x: 1, length: 3, id: 0x59d939, row: 1, col: 0 }]);
  // Two images side by side, the first one scrolled in from its third column.
  assert.deepEqual(placeholderRuns(line([P + M0 + M2, P + M0 + M3, P + M0 + M0], [5, 5, 6])), [
    { x: 0, length: 2, id: 5, row: 0, col: 2 },
    { x: 2, length: 1, id: 6, row: 0, col: 0 },
  ]);
  // The same image again starts a new run.
  assert.deepEqual(placeholderRuns(line([P + M0 + M0, P + M0 + M0], 5)).map((r) => [r.x, r.col]), [[0, 0], [1, 0]]);
  assert.deepEqual(placeholderRuns(line([P + M296 + M296], 5)), [{ x: 0, length: 1, id: 5, row: 296, col: 296 }]);
});

test('marks left out follow from the cell before; the third is the id’s highest byte', () => {
  assert.deepEqual(placeholderRuns(line([P + M2, P, P + M2 + M2], 5)), [{ x: 0, length: 3, id: 5, row: 2, col: 0 }]);
  assert.deepEqual(placeholderRuns(line([P + M0 + M0 + M2, P + M0 + M1, P], 5)), [{ x: 0, length: 3, id: 5 + 2 * 2 ** 24, row: 0, col: 0 }]);
  assert.deepEqual(placeholderRuns(line([P, ' ', P], null)).map((r) => [r.x, r.id, r.col]), [[0, 0, 0], [2, 0, 0]], 'not across a gap');
});

test('an image is as large as fits its cells, in the middle', () => {
  assert.deepEqual(fitted(200, 100, { w: 100, h: 100 }), { x: 0, y: 25, w: 100, h: 50 });
  assert.deepEqual(fitted(10, 20, { w: 100, h: 100 }), { x: 25, y: 0, w: 50, h: 100 });
});
