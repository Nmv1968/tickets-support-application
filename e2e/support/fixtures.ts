import { randomBytes } from 'node:crypto';
import { test as base } from '@playwright/test';
import type { BrowserContextOptions, Page } from '@playwright/test';
import { watchLiveRegions } from './a11y';
import { FIRST_SPACE } from './accounts';
import { Api } from './api';
import type { RoleChoice, Space, TestUser } from './api';
import { BASE_URL, TIME_ZONE } from './env';
import { startMcp } from './mcp';
import type { McpServer } from './mcp';
import { adminToken, loggedIn } from './session';

/** A space made for one test, with the API as the admin in it. */
export interface TestSpace extends Space {
  api: Api;
}

interface Fixtures {
  /** The API as the admin in the first space, to set up what a test needs and to look at what it stored. */
  api: Api;
  /** Unique to this test: it goes into every name the test creates, so no two tests share data. */
  uid: string;
  /**
   * A user of its own for the test, for what is kept per user (columns, the filter panel): an agent
   * unless asked for another role. In the first space, or only in `space`, where the role may be one of
   * the team (`space.api.createRole`).
   */
  newUser: (role?: RoleChoice, space?: TestSpace) => Promise<TestUser>;
  /**
   * A superadmin of its own for the test, who is also an administrator of the first space as the one of
   * the .env is. For the console: the passwords a superadmin gives are limited by the minute, and the
   * audit says who did each thing.
   */
  newSuperadmin: () => Promise<TestUser>;
  /** A space of its own for the test, empty and with nobody in it: `api.addMember` puts a user in it. Named after its number in the test unless given a name. */
  newSpace: (name?: string) => Promise<TestSpace>;
  /**
   * A browser of its own, logged in as that user, with the options given (a theme, a screen size). In
   * `space`, by its slug: who is in a single space needs none, and who is in several gets to the
   * selector without it.
   */
  pageAs: (user: Pick<TestUser, 'username' | 'password'>, options?: BrowserContextOptions & { space?: string }) => Promise<Page>;
  /** An MCP server of its own on this stack (support/mcp.ts), with that configuration and nothing else. */
  mcp: (env: Record<string, string>) => Promise<McpServer>;
}

export const test = base.extend<Fixtures>({
  // Every page is watched for live regions that come with their words (see expectAccessible).
  context: async ({ context }, use) => {
    await watchLiveRegions(context);
    await use(context);
  },

  // Without the cookie of the browser: a request of a test says by itself whose it is (adminHeaders), or is of nobody.
  request: async ({ playwright }, use) => {
    const request = await playwright.request.newContext({ baseURL: BASE_URL, storageState: { cookies: [], origins: [] } });
    await use(request);
    await request.dispose();
  },

  api: async ({}, use) => {
    const api = await Api.as(adminToken(), FIRST_SPACE.slug);
    await use(api);
    await api.dispose();
  },

  uid: async ({}, use) => {
    await use(`${Date.now().toString(36)}${randomBytes(3).toString('hex')}`);
  },

  newUser: async ({ api, uid }, use) => {
    let count = 0;
    await use(async (role, space) => {
      count++;
      const username = `e2e.${uid}.${count}`;
      return (space?.api ?? api).createUser({ username, name: `Usuario Demo ${count} ${uid}`, password: randomBytes(12).toString('hex') }, role);
    });
  },

  newSuperadmin: async ({ api, newUser }, use) => {
    await use(async () => {
      const user = await newUser('ADMIN');
      await api.makeSuperadmin(user);
      return user;
    });
  },

  newSpace: async ({ api, uid }, use) => {
    const spaces: TestSpace[] = [];
    let count = 0;
    await use(async (name) => {
      count++;
      const space = await api.createSpace({ slug: `e2e-${uid}-${count}`, name: name ?? `Equipo Demo ${count} ${uid}` });
      const made = { ...space, api: await Api.as(adminToken(), space.slug) };
      spaces.push(made);
      return made;
    });
    await Promise.all(spaces.map((space) => space.api.dispose()));
  },

  pageAs: async ({ browser }, use) => {
    const contexts: Awaited<ReturnType<typeof browser.newContext>>[] = [];
    await use(async (user, { space, ...options } = {}) => {
      const context = await browser.newContext({ ...options, baseURL: BASE_URL, timezoneId: TIME_ZONE, locale: 'es-EC', storageState: await loggedIn(user, space) });
      contexts.push(context);
      await watchLiveRegions(context);
      return context.newPage();
    });
    await Promise.all(contexts.map((context) => context.close()));
  },

  mcp: async ({}, use) => {
    const servers: McpServer[] = [];
    await use(async (env) => {
      const server = await startMcp(env);
      servers.push(server);
      return server;
    });
    await Promise.all(servers.map((server) => server.close()));
  },
});

export { expect } from '@playwright/test';
