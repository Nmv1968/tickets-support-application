import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { BASE_URL, E2E_DIR } from './env';

/** The answer of a tool: `text` is what the assistant reads, and `json()` parses it. */
export interface ToolAnswer {
  isError: boolean;
  text: string;
  json<T>(): T;
}

/** A server of `mcp/`, running as an assistant has it. */
export interface McpServer {
  call(tool: string, args?: Record<string, unknown>): Promise<ToolAnswer>;
  close(): Promise<void>;
}

/** The client of the tests of `mcp/`, which has no types. It needs `npm ci` in `mcp/`. */
const CLIENT = pathToFileURL(join(E2E_DIR, '..', 'mcp', 'test', 'mcp-client.mjs')).href;

/** Starts `mcp/server.mjs` on this stack, with `env` as its configuration and nothing else. */
export async function startMcp(env: Record<string, string>): Promise<McpServer> {
  const client = (await import(CLIENT)) as { startMcp(env: Record<string, string>): Promise<McpServer> };
  return client.startMcp({ SUPPORT_API_URL: `${BASE_URL}/api`, ...env });
}
