// A file tapped in a stream's terminal, waiting for that stream's Files tab to show it.
import { state, type TerminalFile } from '@briardr/sdk';

export const fileRequests = state<Record<string, TerminalFile>>({});

export function consumeFileRequest(streamId: string) {
  const { [streamId]: _, ...rest } = fileRequests.value;
  fileRequests.value = rest;
}
