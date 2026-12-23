// Fingers on an image shown full screen: a pinch zooms around the fingers, a finger moves a zoomed image,
// a double tap zooms in where it is or back out, and a swipe down on an image that isn't zoomed closes it.
export interface Point {
  x: number;
  y: number;
}
export interface Size {
  w: number;
  h: number;
}

const MAX = 8;
const DOUBLE = 2.5;
const TAP_SLOP = 10;
const TAP_MS = 300;
/** How far down a swipe goes to close, in CSS px. */
const CLOSE = 90;

export class Zoom {
  /** The image's scale over fitting the screen, and how far its middle is from the screen's. */
  scale = 1;
  x = 0;
  y = 0;
  /** How far a swipe that may close has come. */
  pulled = 0;
  private fingers = new Map<number, Point>();
  private start: Point & { at: number } = { x: 0, y: 0, at: 0 };
  private lastTap: (Point & { at: number }) | null = null;
  /** Only one finger since the first went down, so it can still be a tap or a swipe. */
  private single = false;
  private readonly screen: () => Size;
  private readonly image: () => Size;

  /** The sizes of the screen and of the image as it fits it, not zoomed. Points are from the screen's middle. */
  constructor(screen: () => Size, image: () => Size) {
    this.screen = screen;
    this.image = image;
  }

  down(id: number, p: Point, at: number) {
    this.single = this.fingers.size === 0;
    if (this.single) this.start = { ...p, at };
    else this.pulled = 0;
    this.fingers.set(id, p);
  }

  move(id: number, p: Point) {
    if (!this.fingers.has(id)) return;
    const before = this.grip();
    this.fingers.set(id, p);
    const now = this.grip();
    if (this.single && this.scale === 1) this.pulled = Math.max(0, p.y - this.start.y);
    else this.to(this.scale * (before.spread && now.spread ? now.spread / before.spread : 1), before.middle, now.middle);
  }

  /** A finger went up at `at` ms. True when that closes the image. */
  up(id: number, at: number): boolean {
    const p = this.fingers.get(id);
    this.fingers.delete(id);
    if (!p || !this.single) return false;
    const pulled = this.pulled;
    this.pulled = 0;
    if (pulled > CLOSE && Math.abs(p.x - this.start.x) < pulled) return true;
    const near = (a: Point) => Math.hypot(p.x - a.x, p.y - a.y) < TAP_SLOP;
    if (!near(this.start) || at - this.start.at > TAP_MS) this.lastTap = null;
    else if (this.lastTap && at - this.lastTap.at < TAP_MS && Math.hypot(p.x - this.lastTap.x, p.y - this.lastTap.y) < 3 * TAP_SLOP) {
      this.lastTap = null;
      this.to(this.scale > 1 ? 1 : DOUBLE, p, p);
    } else this.lastTap = { ...p, at };
    return false;
  }

  cancel(id: number) {
    this.fingers.delete(id);
    this.pulled = 0;
    this.single = false;
  }

  /** Zooms to `scale`, moving what is at `from` to `to`, as far as the image's edges allow. */
  to(scale: number, from: Point, to: Point) {
    const next = Math.min(MAX, Math.max(1, scale));
    const [screen, image] = [this.screen(), this.image()];
    const within = (v: number, size: number, room: number) => {
      const max = Math.max(0, (size * next - room) / 2);
      return Math.min(max, Math.max(-max, v));
    };
    const k = next / this.scale;
    this.x = within(to.x - (from.x - this.x) * k, image.w, screen.w);
    this.y = within(to.y - (from.y - this.y) * k, image.h, screen.h);
    this.scale = next;
  }

  /** The middle of the fingers down, and how far apart two are. */
  private grip(): { middle: Point; spread: number } {
    const [a, b] = this.fingers.values();
    if (!a) return { middle: { x: 0, y: 0 }, spread: 0 };
    if (!b) return { middle: a, spread: 0 };
    return { middle: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, spread: Math.hypot(a.x - b.x, a.y - b.y) };
  }
}
