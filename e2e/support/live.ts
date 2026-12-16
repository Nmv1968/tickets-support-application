import { BASE_URL } from './env';

/** A message of a stream of live changes: its name, and what it carries. */
export interface LiveMessage {
  type: string;
  data: string;
}

/** A stream of live changes (GET /api/events) read as it arrives. */
export interface LiveStream {
  status: number;
  /** What a refusal says to wait, in seconds; null without it. */
  retryAfter: string | null;
  /** What came, in order, without the heartbeats. */
  messages: LiveMessage[];
  /** The server ended it. */
  ended: () => boolean;
  close: () => void;
}

/** Opens a stream with this token, through nginx as the web does, in the space named or in the one that needs no choice. */
export async function openLive(token: string, space?: string): Promise<LiveStream> {
  const abort = new AbortController();
  const headers = { Authorization: `Bearer ${token}`, Accept: 'text/event-stream', ...(space && { 'X-Space': space }) };
  const response = await fetch(`${BASE_URL}/api/events`, { headers, signal: abort.signal });
  const messages: LiveMessage[] = [];
  let ended = false;
  const reader = response.body?.pipeThrough(new TextDecoderStream()).getReader();
  void (async () => {
    let text = '';
    try {
      for (let part = await reader?.read(); part && !part.done; part = await reader?.read()) {
        const blocks = (text + part.value).split(/\r?\n\r?\n/);
        text = blocks.pop() ?? '';
        for (const block of blocks) {
          const field = (name: string): string => new RegExp(`^${name}: ?(.*)$`, 'm').exec(block)?.[1] ?? '';
          if (field('event') && field('event') !== 'ping') messages.push({ type: field('event'), data: field('data') });
        }
      }
    } catch {
      // Cut, or closed by the test.
    }
    ended = !abort.signal.aborted;
  })();
  return { status: response.status, retryAfter: response.headers.get('retry-after'), messages, ended: () => ended, close: () => abort.abort() };
}
