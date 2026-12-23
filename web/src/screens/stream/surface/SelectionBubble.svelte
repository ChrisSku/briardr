<!--
  Over text selected with a finger: a handle at each end, and a bubble with what to do with the text, which
  makes way while a finger drags. They lie in the terminal's host, and keep what touches them from it.
-->
<script lang="ts">
  import type { Drag } from './touch.ts';
  import type { Ends, TouchSelection } from './selection.svelte.ts';

  interface Props {
    selection: TouchSelection;
    host: HTMLElement;
    onCopy: () => void;
    /** Opens the screen's text in a sheet, where the device's own text tools work. */
    onSheet: () => void;
  }
  let { selection, host, onCopy, onSheet }: Props = $props();

  /** Between the bubble and the text, which leaves room for a handle's knob. */
  const GAP = 20;

  let resized = $state(0);
  let w = $state(0);
  let h = $state(0);
  $effect(() => {
    const sizes = new ResizeObserver(() => resized++);
    sizes.observe(host);
    return () => sizes.disconnect();
  });

  const box = $derived.by(() => (void resized, void selection.place('fixed'), host.getBoundingClientRect()));
  /** An end in the host's own coordinates. */
  const at = (which: keyof Ends) => {
    const p = selection.place(which);
    return p && { ...p, x: p.x - box.left, y: p.y - box.top };
  };
  const handles = $derived((['fixed', 'moving'] as const).map((which) => ({ which, at: at(which) })));

  const bubble = $derived.by(() => {
    const [a, b] = handles.map((x) => x.at);
    const first = a?.first ? a : b?.first ? b : null;
    const last = a && !a.first ? a : b && !b.first ? b : null;
    const above = first ? first.y - h - GAP : -1;
    const below = last ? last.y + last.h + GAP : box.height;
    // Above the text, or under it; over it where neither has room.
    const top = above >= 4 ? above : below + h <= box.height - 4 ? below : (box.height - h) / 2;
    const middle = first && last && first.y === last.y ? (first.x + last.x) / 2 : box.width / 2;
    return { top, left: Math.max(6, Math.min(box.width - w - 6, middle - w / 2)) };
  });

  let drag: { id: number; to: Drag } | null = null;
  function grab(e: PointerEvent, which: keyof Ends) {
    e.stopPropagation();
    if (drag) return;
    const to = selection.dragEnd(which, e.clientX, e.clientY);
    if (!to) return;
    drag = { id: e.pointerId, to };
    // The finger may leave the handle, and the handle changes places when it passes the other.
    const move = (m: PointerEvent) => m.pointerId === drag?.id && drag.to.move(m.clientX, m.clientY);
    const end = (m: PointerEvent) => {
      if (m.pointerId !== drag?.id) return;
      drag.to.end();
      drag = null;
      window.removeEventListener('pointermove', move, true);
      window.removeEventListener('pointerup', end, true);
      window.removeEventListener('pointercancel', end, true);
    };
    window.addEventListener('pointermove', move, true);
    window.addEventListener('pointerup', end, true);
    window.addEventListener('pointercancel', end, true);
  }
  const keep = (e: Event) => e.stopPropagation();
</script>

{#each handles as { which, at: p } (which)}
  {#if p}
    <!-- A finger's; the sheet is the way without one. -->
    <div class={['sel-handle', p.first ? 'is-first' : 'is-last']} aria-hidden="true" style:left="{p.x}px" style:top="{p.y}px" style:height="{p.h}px" onpointerdown={(e) => grab(e, which)}></div>
  {/if}
{/each}
{#if !selection.dragging}
  <div class="sel-bubble" role="toolbar" aria-label="Selected text" tabindex="-1" bind:offsetWidth={w} bind:offsetHeight={h} style:left="{bubble.left}px" style:top="{bubble.top}px" onpointerdown={keep} onpointerup={keep}>
    <button onclick={onCopy}>Copy</button>
    <button aria-label="Select line" onclick={() => selection.selectLines()}>Line</button>
    <button aria-label="Select all" onclick={() => selection.selectAll()}>All</button>
    <button onclick={onSheet}>As text…</button>
  </div>
{/if}

<style>
  .sel-handle { position: absolute; z-index: 4; width: 2px; margin-left: -1px; background: var(--ink-default); touch-action: none; }
  .sel-handle::before { content: ''; position: absolute; left: -5px; width: 12px; height: 12px; border-radius: 50%; background: var(--ink-default); }
  .sel-handle.is-first::before { bottom: 100%; margin-bottom: -2px; }
  .sel-handle.is-last::before { top: 100%; margin-top: -2px; }
  /* What a finger can grab: mostly on the knob's side, away from the other handle and the text. */
  .sel-handle::after { content: ''; position: absolute; left: -21px; width: 44px; top: -8px; bottom: -8px; }
  .sel-handle.is-first::after { top: -26px; right: -8px; left: auto; }
  .sel-handle.is-last::after { bottom: -26px; left: -8px; }
  .sel-bubble {
    position: absolute; z-index: 5; display: flex; max-width: calc(100% - 12px); border-radius: 12px; overflow: hidden;
    background: var(--bg-raised); color: var(--text-primary); border: 1px solid var(--line-default); box-shadow: var(--shadow-menu);
  }
  .sel-bubble button { min-height: 44px; padding: 0 14px; border: 0; background: none; color: inherit; font: inherit; font-size: 0.94rem; white-space: nowrap; cursor: pointer; }
  .sel-bubble button + button { border-left: 1px solid var(--line-default); }
  .sel-bubble button:active { background: var(--bg-selected); }
  .sel-bubble button:focus-visible { outline: 2px solid var(--ink-default); outline-offset: -2px; }
</style>
