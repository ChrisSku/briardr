// Fingers, the mouse and the wheel on the terminal; the keyboard goes to xterm's own input.
//  - A tap opens a link, a file or an image, and a swipe scrolls (touch.ts). A hold or a double tap selects text
//    (selection.svelte.ts); on what a tap opens, a hold opens its menu. With text selected, a tap ends that.
//  - The mouse is as in a real terminal, and its right button opens the menu (mouse.ts).
//  - A wheel or trackpad scrolls, captured before xterm sees it: with no scrollback, xterm would turn the
//    wheel into arrow keys.
// Scrolling sends one scroll event per row crossed, anchored at a cell (scroll.ts); the controller drops
// it, never queues it, unless this device is controlling.
//
// On a touch screen the key bar's keyboard key opens and closes the on-screen keyboard: a tap opens a
// link and a swipe scrolls, both leaving the keyboard as it is. With the bar hidden for a hardware
// keyboard, where no on-screen one shows, a tap puts the focus in the terminal instead. iOS follows a
// tap with a mousedown, on which xterm would focus its input (opening the keyboard) or the page would
// take focus (closing it), so that mousedown stops here.
import { toast } from '../../../store.ts';
import type { TerminalController } from '../../../terminal/controller.ts';
import type { FileLink } from '../../../terminal/files.ts';
import { logicalLineAt, screenSelection, selectedText } from '../../../terminal/links.ts';
import { openMenu, type MenuItem } from '../../../ui/kit.ts';
import { mouseInput } from './mouse.ts';
import { RowScroll, wheelPixels } from './scroll.ts';
import type { TouchSelection } from './selection.svelte.ts';
import type { SurfaceSheet } from './Sheets.svelte';
import { touchGestures, type Cell } from './touch.ts';

export interface PointerOptions {
  /** The key bar shows. Without it, a tap puts the focus in the terminal. */
  keyBar: () => boolean;
  /** Opens a sheet over the terminal (Select Text, an image). */
  open: (sheet: SurfaceSheet) => void;
}

/** The longest time between a double tap's taps, in ms. */
const DOUBLE_TAP_MS = 300;

export const copy = (text: string, msg: string) =>
  navigator.clipboard.writeText(text).then(
    () => toast(msg),
    () => toast('Copying isn’t allowed here.'),
  );

/** The terminal host's pointer handlers, and `dispose` to end a mouse press when the terminal goes. */
export function terminalPointer(ctl: TerminalController, selection: TouchSelection, opts: PointerOptions) {
  const openLink = (url: string) => ctl.opts.onLink(url);

  const linkMenu = (url: string): MenuItem[] => [
    { label: 'Open Link', icon: 'link', onSelect: () => openLink(url) },
    { label: 'Copy Link', icon: 'copy', onSelect: () => copy(url, 'Link copied') },
  ];

  const fileMenu = ({ text, file }: FileLink): MenuItem[] => [
    { label: file.dir ? 'Open Folder' : 'Open File', icon: file.dir ? 'folder' : 'file', onSelect: () => ctl.opts.files?.open(file) },
    { label: 'Copy Path', icon: 'copy', onSelect: () => copy(text, 'Path copied') },
  ];

  /** What a link or a file at a cell offers, and what the menu is about. */
  const targetMenu = ({ col, row }: Cell): { items: MenuItem[]; title: string } | null => {
    const link = ctl.linkAt(col, row);
    if (link) return { items: linkMenu(link), title: link };
    const file = ctl.knownFileAt(col, row);
    return file && { items: fileMenu(file), title: file.text };
  };

  const viewImage = (url: string) => opts.open({ k: 'image', url });

  const cellMenu = (cell: Cell): MenuItem[] => {
    const image = ctl.imageAt(cell.col, cell.row);
    return image ? [{ label: 'View Image', icon: 'image', onSelect: () => viewImage(image) }] : textMenu(cell);
  };

  const textMenu = ({ col, row }: Cell): MenuItem[] => {
    const abs = ctl.term.buffer.active.viewportY + row;
    return [
      { label: 'Copy Line', icon: 'copy', onSelect: () => copy(logicalLineAt(ctl.term, abs).text.trimEnd(), 'Line copied') },
      { label: 'Select Text…', icon: 'clipboard', onSelect: () => opts.open({ k: 'select', ...screenSelection(ctl.term, row, col) }) },
    ];
  };

  const scroll = (rows: number, cell: Cell) => {
    for (; rows; rows -= Math.sign(rows)) ctl.scroll(rows < 0 ? 'up' : 'down', cell.col, cell.row);
  };

  let lastTap = { at: -Infinity, cell: { col: 0, row: 0 } };
  const touch = touchGestures(ctl, {
    tap(cell) {
      if (selection.active) return selection.clear();
      const link = ctl.linkAt(cell.col, cell.row);
      if (link) return openLink(link);
      const image = ctl.imageAt(cell.col, cell.row);
      if (image) return viewImage(image);
      const { at, cell: before } = lastTap;
      lastTap = { at: performance.now(), cell };
      if (lastTap.at - at < DOUBLE_TAP_MS && Math.abs(cell.row - before.row) <= 1 && Math.abs(cell.col - before.col) <= 3) return selection.start(before)?.end();
      if (!opts.keyBar()) ctl.focus();
      void ctl.fileAt(cell.col, cell.row)?.then((f) => f && !selection.active && ctl.opts.files?.open(f.file));
    },
    hold(cell, at) {
      const target = targetMenu(cell);
      const drag = target || ctl.imageAt(cell.col, cell.row) ? null : selection.start(cell);
      if (drag) return drag;
      const select: MenuItem = { label: 'Select Text', icon: 'clipboard', onSelect: () => selection.start(cell)?.end() };
      openMenu(target ? [...target.items, select] : cellMenu(cell), at, target?.title);
      return null;
    },
    scroll(rows, cell) {
      // The text selected stays in this terminal's own history; elsewhere other text takes its place.
      if (!ctl.scrollsHere) selection.clear();
      scroll(rows, cell);
    },
  });
  const mouse = mouseInput(ctl, (sel) => copy(sel, 'Copied'));
  const wheel = new RowScroll();
  let lastPointer = 'mouse';

  return {
    handlers: {
      onpointerdown(e: PointerEvent) {
        lastPointer = e.pointerType;
        if (e.pointerType === 'mouse') mouse.press(e);
        else {
          touch.down(e);
          // Asks about a file's name now, so a hold has the answer.
          const cell = ctl.cellAt(e.clientX, e.clientY);
          void ctl.fileAt(cell.col, cell.row);
        }
      },
      onpointermove(e: PointerEvent) {
        if (e.pointerType === 'mouse') mouse.move(e);
        else touch.move(e);
      },
      onpointerup: touch.up,
      onpointercancel: touch.cancel,
      onmousedowncapture(e: MouseEvent) {
        if (lastPointer === 'mouse') return;
        e.preventDefault();
        e.stopPropagation();
      },
      onwheelcapture(e: WheelEvent) {
        e.preventDefault();
        e.stopPropagation();
        const h = ctl.cell().h;
        scroll(wheel.add(wheelPixels(e, h), h), ctl.cellAt(e.clientX, e.clientY));
      },
      oncontextmenu(e: MouseEvent) {
        e.preventDefault();
        if (lastPointer !== 'mouse') return; // Android's own hold, which touch.ts has handled
        const cell = ctl.cellAt(e.clientX, e.clientY);
        const sel = selectedText(ctl.term);
        const items = targetMenu(cell)?.items ?? cellMenu(cell);
        if (sel) items.unshift({ label: 'Copy Selection', icon: 'copy', onSelect: () => copy(sel, 'Copied') });
        openMenu(items, { x: e.clientX, y: e.clientY });
      },
    },
    dispose: mouse.end,
  };
}
