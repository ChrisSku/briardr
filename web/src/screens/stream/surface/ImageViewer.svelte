<!--
  An image from the terminal, full screen: tapped there, or View Image in the terminal's menu. Pinch,
  double tap, or the wheel zooms (zoom.ts); a swipe down, the close button or Escape closes it.
-->
<script lang="ts">
  import { onMount } from 'svelte';
  import { Icon } from '../../../ui/icons/index.ts';
  import { Zoom, type Point } from './zoom.ts';

  let { url, onClose }: { url: string; onClose: () => void } = $props();

  let view: HTMLDivElement;
  let img = $state<HTMLImageElement>()!;
  let close: HTMLButtonElement;
  let failed = $state(false);
  let transform = $state('');
  const zoom = new Zoom(
    () => ({ w: view.clientWidth, h: view.clientHeight }),
    () => {
      const k = Math.min(view.clientWidth / (img.naturalWidth || 1), view.clientHeight / (img.naturalHeight || 1));
      return { w: img.naturalWidth * k, h: img.naturalHeight * k };
    },
  );
  const show = () => (transform = `translate(${zoom.x}px, ${zoom.y + zoom.pulled}px) scale(${zoom.scale})`);
  const at = (e: MouseEvent): Point => ({ x: e.clientX - view.clientWidth / 2, y: e.clientY - view.clientHeight / 2 });

  // What had focus before; the terminal's input, if the keyboard was up.
  const before = document.activeElement as HTMLElement | null;
  onMount(() => {
    close.focus();
    return () => before?.focus?.();
  });

  const handlers = {
    onpointerdown(e: PointerEvent) {
      if (close.contains(e.target as Node)) return;
      view.setPointerCapture(e.pointerId);
      zoom.down(e.pointerId, at(e), e.timeStamp);
    },
    onpointermove(e: PointerEvent) {
      zoom.move(e.pointerId, at(e));
      show();
    },
    onpointerup(e: PointerEvent) {
      if (zoom.up(e.pointerId, e.timeStamp)) onClose();
      else show();
    },
    onpointercancel(e: PointerEvent) {
      zoom.cancel(e.pointerId);
      show();
    },
    onwheel(e: WheelEvent) {
      e.preventDefault();
      zoom.to(zoom.scale * Math.exp(-e.deltaY / 200), at(e), at(e));
      show();
    },
    onkeydown(e: KeyboardEvent) {
      e.stopPropagation(); // not for the terminal below
      if (e.key === 'Escape') onClose();
      else if (e.key === 'Tab') e.preventDefault(); // the close button is the only control
    },
  };
</script>

<div class="viewer" bind:this={view} role="dialog" aria-modal="true" aria-label="Image" tabindex="-1" {...handlers}>
  {#if failed}
    <p>Couldn’t load this image.</p>
  {:else}
    <img bind:this={img} src={url} alt="From the terminal" draggable="false" style:transform onerror={() => (failed = true)} />
  {/if}
  <button class="icon-btn" bind:this={close} onclick={onClose} aria-label="Close">
    <Icon name="close" />
  </button>
</div>

<style>
  /* Black in light mode too, as photo viewers are. */
  .viewer { position: fixed; inset: 0; z-index: 50; background: #000; color: #fff; overflow: hidden; touch-action: none; outline: none; -webkit-user-select: none; user-select: none; -webkit-touch-callout: none; }
  img { width: 100%; height: 100%; object-fit: contain; will-change: transform; }
  p { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; margin: 0; }
  button { position: absolute; top: calc(env(safe-area-inset-top) + 8px); right: calc(env(safe-area-inset-right) + 8px); color: #fff; background: rgb(40 40 40 / 0.8); border-radius: 50%; }
</style>
