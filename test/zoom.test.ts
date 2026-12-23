// Fingers on an image shown full screen (web/src/screens/stream/surface/zoom.ts).
import assert from 'node:assert/strict';
import { test } from 'bun:test';
import { Zoom } from '../web/src/screens/stream/surface/zoom.ts';

/** A 400x800 screen with a 400x200 image in it. */
const viewer = () => new Zoom(() => ({ w: 400, h: 800 }), () => ({ w: 400, h: 200 }));
const state = (z: Zoom) => [z.scale, z.x, z.y];

test('a pinch zooms around the fingers, up to 8 times and never smaller than the screen', () => {
  const z = viewer();
  z.down(1, { x: 50, y: 0 }, 0);
  z.down(2, { x: 150, y: 0 }, 10);
  z.move(2, { x: 250, y: 0 }); // twice as far apart: the middle goes from 100 to 150
  assert.deepEqual(state(z), [2, -50, 0], 'what was between the fingers still is');
  z.move(2, { x: 5000, y: 0 });
  assert.equal(z.scale, 8);
  z.move(2, { x: 51, y: 0 });
  assert.deepEqual(state(z).map(Math.abs), [1, 0, 0]);
  assert.equal(z.up(2, 400), false);
  assert.equal(z.up(1, 400), false, 'the end of a pinch is no tap or swipe');
});

test('a finger moves a zoomed image only to its edges', () => {
  const z = viewer();
  z.to(2, { x: 0, y: 0 }, { x: 0, y: 0 });
  z.down(1, { x: 0, y: 0 }, 0);
  z.move(1, { x: 30, y: 40 });
  assert.deepEqual(state(z), [2, 30, 0], '400 px high on 800: nothing to move up or down');
  z.move(1, { x: 999, y: 40 });
  assert.deepEqual(state(z), [2, 200, 0]);
  assert.equal(z.up(1, 100), false, 'and it doesn’t close');
});

test('a double tap zooms in where it is, and out again; two slow taps do nothing', () => {
  const z = viewer();
  const tap = (x: number, at: number) => (z.down(1, { x, y: 0 }, at), z.up(1, at + 50));
  tap(80, 0);
  tap(80, 1000);
  assert.equal(z.scale, 1);
  tap(82, 1150);
  assert.deepEqual([z.scale, Math.round(z.x)], [2.5, -123]);
  tap(0, 3000);
  tap(0, 3150);
  assert.deepEqual(state(z).map(Math.abs), [1, 0, 0]);
});

test('a swipe down closes; a short or sideways one doesn’t', () => {
  const swipe = (x: number, y: number) => {
    const z = viewer();
    z.down(1, { x: 0, y: 0 }, 0);
    z.move(1, { x, y });
    assert.equal(z.pulled, Math.max(0, y), 'the image follows the finger');
    const closed = z.up(1, 200);
    assert.equal(z.pulled, 0);
    return closed;
  };
  assert.equal(swipe(10, 150), true);
  assert.equal(swipe(10, 50), false);
  assert.equal(swipe(200, 150), false);
  assert.equal(swipe(0, -200), false);
});
