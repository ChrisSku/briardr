import { definePlugin } from '@briardr/sdk';
import FilesSurface from './FilesSurface.svelte';
import { fileRequests } from './requests.ts';

export default definePlugin({
  streamTabs: { files: FilesSurface },
  onTerminalFile(file, stream, briardr) {
    fileRequests.value = { ...fileRequests.value, [stream.id]: file };
    briardr.openTab('files');
    return true;
  },
});
