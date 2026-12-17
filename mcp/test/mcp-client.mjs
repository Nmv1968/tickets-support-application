// Starts server.mjs as an assistant would, over stdio, and calls its tools.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { TEST_PASSWORD, TEST_USERNAME } from './fake-api.mjs';

const MCP_DIR = resolve(import.meta.dirname, '..');
/** A file that does not exist: the server must never read the .env of the installation. */
export const NO_ENV_FILE = join(tmpdir(), `soporte-mcp-pruebas-sin-env-${process.pid}`);

/**
 * `env` is all the configuration the server gets, on top of the few variables the SDK passes on
 * (PATH and the like). A value left undefined is not set. `dir` is the folder of server.mjs, for a copy of it.
 */
export async function startMcp(env, dir = MCP_DIR) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(dir, 'server.mjs')],
    cwd: dir,
    env: Object.fromEntries(Object.entries({ ...getDefaultEnvironment(), SUPPORT_ENV_FILE: NO_ENV_FILE, ...env }).filter(([, value]) => value !== undefined)),
    stderr: 'pipe',
  });
  let stderr = '';
  transport.stderr?.on('data', (chunk) => (stderr += chunk));
  const client = new Client({ name: 'pruebas', version: '1.0.0' });
  await client.connect(transport);

  return {
    client,
    get stderr() {
      return stderr;
    },
    /** Calls a tool. `text` is what the assistant reads, `content` every block (images too); `json()` parses `text`. */
    async call(name, args = {}) {
      const result = await client.callTool({ name, arguments: args });
      const text = result.content
        .filter((part) => part.type === 'text')
        .map((part) => part.text)
        .join('\n');
      return { isError: result.isError === true, text, content: result.content, json: () => JSON.parse(text) };
    },
    close: () => client.close(),
  };
}

/** The server as the tests of the tools use it: over the fake API `api`, logging in as its test user, plus `env`. */
export function startMcpOn(api, env = {}, dir = undefined) {
  return startMcp({ SUPPORT_API_URL: api.url, SUPPORT_USERNAME: TEST_USERNAME, SUPPORT_PASSWORD: TEST_PASSWORD, ...env }, dir);
}
