import { expect, request as playwrightRequest } from '@playwright/test';
import type { APIRequestContext, APIResponse } from '@playwright/test';
import type { SessionUser, SpaceRole, UserRole } from './accounts';
import { BASE_URL } from './env';

/** The two roles every space has, by the key they had in the v1. A team may have others, which have none. */
export type Role = 'ADMIN' | 'AGENT';

/** A space of the installation, as its superadmins read it. */
export interface Space {
  id: number;
  slug: string;
  name: string;
}

/**
 * What the API answers to the login of a program: the token goes in `Authorization: Bearer`. The web
 * gets no token but a cookie (support/session.ts).
 */
export interface Session {
  token: string;
  user: SessionUser;
  /** The same as `user.space`: null while there is one to choose, from `spaces`. */
  space: Space | null;
  spaces?: (Space & { status: 'ACTIVE' | 'SUSPENDED'; role: string | null; enter: boolean })[];
  multiSpace: boolean;
}

/** A user of the space, as whoever manages the users reads it (GET /users). */
export interface User {
  id: number;
  username: string;
  name: string;
  /** In this space: each one a user is in has its own. */
  active: boolean;
  canLogin: boolean;
  superadmin: boolean;
  assistant: boolean;
  spaceRole: UserRole;
  /** The role of the v1: null when theirs is one of the team. */
  role: Role | null;
}

export interface Company {
  id: number;
  name: string;
}

export interface SupportType {
  id: number;
  name: string;
  color: string;
}

export interface Ticket {
  id: number;
  code: string;
  description: string;
  companyId: number;
  company: string;
  status: 'PENDING' | 'RESOLVED' | 'UNRESOLVED';
  priority: 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL' | null;
  archivedAt: string | null;
  /** By name, as the support types. */
  assignees: Pick<Assignee, 'id' | 'name'>[];
  supportTypes: SupportType[];
}

export interface TicketInput {
  companyId: number;
  description: string;
  date?: string;
  status?: Ticket['status'];
  priority?: Ticket['priority'];
  supportTypeIds?: number[];
  assigneeIds?: number[];
  moduleId?: number;
  promisedDate?: string;
  estimatedMinutes?: number;
  customerReply?: string;
}

/** A responsible person (Configuración > Responsables). */
export interface Assignee {
  id: number;
  name: string;
  /** The user of the space who is this responsible ("Usuario del sistema"), null for none. */
  userId: number | null;
  /** Their name, also once they are no longer in the space; null with `userId`. */
  userName: string | null;
}

/** A notice of the bell: somebody else made the user of the session a responsible of a case. */
export interface Notice {
  id: number;
  createdAt: string;
  /** Null while it is new. */
  readAt: string | null;
  /** The name of who assigned the case; null once that account is gone. */
  actor: string | null;
  /** As the list of cases has it. */
  ticket: Ticket;
}

/** The catalogs of Configuración, by their path in the API. */
export type Catalog = 'companies' | 'assignees' | 'support-types' | 'modules';

/** A file sent from memory, as Playwright's multipart takes it. */
export interface FileUpload {
  name: string;
  mimeType: string;
  buffer: Buffer;
}

/** A role as a test names it: one of the two of every space by its key, one of the team as the API answers it. */
export type RoleChoice = Role | Pick<UserRole, 'id'>;

/** A user made for one test, with the password to log in as it. */
export interface TestUser {
  id: number;
  username: string;
  name: string;
  password: string;
}

/** Fails with the message of the API, not just a status, when it refused. */
async function succeeded(response: APIResponse): Promise<void> {
  expect(response.ok(), `${response.url()} → ${response.status()} ${await response.text()}`).toBe(true);
}

async function body<T>(response: APIResponse): Promise<T> {
  await succeeded(response);
  return (await response.json()) as T;
}

/**
 * Requests that carry these headers and nothing else: never the cookie of the browser of the test,
 * which Playwright would give them too.
 */
export function requests(headers: Record<string, string> = {}): Promise<APIRequestContext> {
  return playwrightRequest.newContext({ baseURL: BASE_URL, extraHTTPHeaders: headers, storageState: { cookies: [], origins: [] } });
}

/** A login, from a context of its own, and what `read` takes from the answer. */
async function postLogin<T>(username: string, password: string, space: string | undefined, read: (response: APIResponse) => Promise<T>): Promise<T> {
  const context = await requests();
  try {
    return await read(await context.post('/api/auth/login', { data: { username, password, space } }));
  } finally {
    await context.dispose();
  }
}

/**
 * A login as a program sends it. `space` is the slug of the space to go in to, for who has to choose:
 * whoever is in several, and a superadmin from the second space of the installation on.
 */
export function login(username: string, password: string, space?: string): Promise<Session> {
  return postLogin(username, password, space, (response) => body<Session>(response));
}

/** The status the API answers to this login, a refusal included. */
export function loginStatus(username: string, password: string): Promise<number> {
  return postLogin(username, password, undefined, (response) => Promise.resolve(response.status()));
}

/** Goes in to the space `slug` with a session that is open, as the selector of the web does: who the user is there. The requests that follow name it in X-Space (`Api.as`). */
export async function selectSpace(token: string, slug: string): Promise<SessionUser & { multiSpace: boolean }> {
  const context = await requests({ Authorization: `Bearer ${token}` });
  try {
    return await body(await context.post('/api/auth/space', { data: { slug } }));
  } finally {
    await context.dispose();
  }
}

/**
 * The API as a test uses it to set up its own data, logged in as one user. The tests do through
 * it what is not the subject of the test, and look through it at what the screen stored.
 */
export class Api {
  private constructor(private readonly http: APIRequestContext) {}

  /** In the space `space`, by its slug, or in the one that needs no choice: the only one the user is in. */
  static async as(token: string, space?: string): Promise<Api> {
    return new Api(await requests({ Authorization: `Bearer ${token}`, ...(space && { 'X-Space': space }) }));
  }

  /** The API as this user in a session opened now: another one, besides those the user already has. */
  static async loggedIn(user: { username: string; password: string }, space?: string): Promise<Api> {
    return Api.as((await login(user.username, user.password, space)).token, space);
  }

  dispose(): Promise<void> {
    return this.http.dispose();
  }

  async createCompany(name: string): Promise<Company> {
    return body<Company>(await this.http.post('/api/companies', { data: { name } }));
  }

  async createSupportType(name: string, color: string): Promise<SupportType> {
    return body<SupportType>(await this.http.post('/api/support-types', { data: { name, color } }));
  }

  async createAssignee(name: string): Promise<Assignee> {
    return body<Assignee>(await this.http.post('/api/assignees', { data: { name } }));
  }

  /** Makes a user of the space the one of a responsible, as "Usuario del sistema" of Configuración does; null takes the link away. */
  async linkAssignee(assignee: { id: number }, user: { id: number } | null): Promise<Assignee> {
    return body<Assignee>(await this.http.patch(`/api/assignees/${assignee.id}`, { data: { userId: user?.id ?? null } }));
  }

  /** The responsibles of the space, the inactive ones too, each with the user it is linked to. */
  async assignees(): Promise<Assignee[]> {
    return body<Assignee[]>(await this.http.get('/api/assignees'));
  }

  /** The notices of the bell of the user of this session (the cases somebody else made them a responsible of), the newest first. */
  async notices(): Promise<{ items: Notice[]; unread: number }> {
    return body<{ items: Notice[]; unread: number }>(await this.http.get('/api/notices'));
  }

  /** A main module, or one inside `parentId`. */
  async createModule(name: string, parentId?: number): Promise<{ id: number }> {
    return body<{ id: number }>(await this.http.post('/api/modules', { data: { name, parentId } }));
  }

  /** Turns an entry of a catalog off: Configuración shows it apart, and the case forms no longer offer it. */
  async deactivate(catalog: Catalog, id: number): Promise<void> {
    await succeeded(await this.http.patch(`/api/${catalog}/${id}`, { data: { active: false } }));
  }

  async createTicket(input: TicketInput): Promise<Ticket> {
    return body<Ticket>(await this.http.post('/api/tickets', { data: input }));
  }

  /** A change to a case made elsewhere, as another person or the assistant would make it. */
  async updateTicket(id: number, input: Partial<TicketInput>): Promise<Ticket> {
    return body<Ticket>(await this.http.patch(`/api/tickets/${id}`, { data: input }));
  }

  async addNote(ticketId: number, text: string): Promise<void> {
    await succeeded(await this.http.post(`/api/tickets/${ticketId}/notes`, { data: { text } }));
  }

  async attach(ticketId: number, files: FileUpload[]): Promise<void> {
    const multipart = new FormData();
    for (const file of files) multipart.append('files', new Blob([new Uint8Array(file.buffer)], { type: file.mimeType }), file.name);
    await succeeded(await this.http.post(`/api/tickets/${ticketId}/attachments`, { multipart }));
  }

  /** Imports a sheet as the dialog "Importar" does once the person confirms it. */
  async importSheet(file: FileUpload): Promise<void> {
    await succeeded(await this.http.post('/api/import', { multipart: { file } }));
  }

  async ticket(id: number): Promise<Ticket> {
    return body<Ticket>(await this.http.get(`/api/tickets/${id}`));
  }

  /** Status of GET /tickets/:id, for a case that should no longer exist. */
  async ticketStatus(id: number): Promise<number> {
    return (await this.http.get(`/api/tickets/${id}`)).status();
  }

  /** The cases the search finds, archived or not. */
  async searchTickets(q: string): Promise<Ticket[]> {
    const page = await body<{ items: Ticket[] }>(await this.http.get('/api/tickets', { params: { q, archived: 'all', pageSize: 100 } }));
    return page.items;
  }

  /** How many cases the dashboard counts from one day to another, archived ones included. */
  async casesBetween(from: string, to: string): Promise<number> {
    return (await body<{ totals: { total: number } }>(await this.http.get('/api/dashboard', { params: { from, to } }))).totals.total;
  }

  /** The roles of the space this session works in: the two of every space, and then the ones of the team. */
  async roles(): Promise<SpaceRole[]> {
    return body<SpaceRole[]>(await this.http.get('/api/roles'));
  }

  /** The id of one of the two roles every space has, in the space this session works in. */
  async roleId(systemKey: Role): Promise<number> {
    return (await this.roles()).find((role) => role.systemKey === systemKey)!.id;
  }

  /** A role of the team, which lets do this and nothing else. */
  async createRole(name: string, permissions: string[]): Promise<SpaceRole> {
    return body<SpaceRole>(await this.http.post('/api/roles', { data: { name, permissions } }));
  }

  /** A user who is in the space this session works in, and in no other. An agent unless the test says otherwise. */
  async createUser(user: Omit<TestUser, 'id'>, role?: RoleChoice): Promise<TestUser> {
    const roleId = typeof role === 'string' ? await this.roleId(role) : role?.id;
    const created = await body<{ id: number }>(await this.http.post('/api/users', { data: { ...user, roleId } }));
    return { ...user, id: created.id };
  }

  async users(): Promise<User[]> {
    return body<User[]>(await this.http.get('/api/users'));
  }

  /** The spaces of the installation. For a superadmin, as those that follow: the routes of the console (tests/superadmin-console.spec.ts). */
  async spaces(): Promise<Space[]> {
    return body<Space[]>(await this.http.get('/api/admin/spaces'));
  }

  /** A new space: with its two roles and its SLA, and nothing else nor anyone in it. */
  async createSpace(space: { slug: string; name: string }): Promise<Space> {
    const { id, slug, name } = await body<Space>(await this.http.post('/api/admin/spaces', { data: space }));
    return { id, slug, name };
  }

  /** Suspends a space, which closes it for its members, or opens it again. */
  async setSpaceStatus(space: Space, status: 'ACTIVE' | 'SUSPENDED'): Promise<void> {
    await succeeded(await this.http.patch(`/api/admin/spaces/${space.id}`, { data: { status } }));
  }

  /** Puts a user in the space with that role, or gives them that role if they are in it already. */
  async addMember(space: Space, user: { id: number }, role: RoleChoice = 'AGENT'): Promise<void> {
    const roles = await this.get<UserRole[]>(`/api/admin/spaces/${space.id}/roles`);
    const roleId = typeof role === 'string' ? roles.find((item) => item.systemKey === role)?.id : role.id;
    await succeeded(await this.http.put(`/api/admin/spaces/${space.id}/members/${user.id}`, { data: { roleId } }));
  }

  async removeMember(space: Space, user: { id: number }): Promise<void> {
    await succeeded(await this.http.delete(`/api/admin/spaces/${space.id}/members/${user.id}`));
  }

  async makeSuperadmin(user: { id: number }): Promise<void> {
    await this.send('PATCH', `/api/admin/users/${user.id}`, { superadmin: true });
  }

  /** Makes the assistant of a space, with what its MCP server logs in with. */
  async createAssistant(space: Space): Promise<{ username: string; password: string; space: string }> {
    return (await body<{ credentials: { username: string; password: string; space: string } }>(await this.http.post(`/api/admin/spaces/${space.id}/assistant`))).credentials;
  }

  /** What a GET answers, for a test that looks at it whole. */
  async get<T>(path: string): Promise<T> {
    return body<T>(await this.http.get(path));
  }

  /** The bytes a GET downloads. */
  async download(path: string): Promise<Buffer> {
    const response = await this.http.get(path);
    await succeeded(response);
    return response.body();
  }

  /** A change made with a request of the API the rest of this class has no name for. */
  async send(method: 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, data?: unknown): Promise<void> {
    await succeeded(await this.http.fetch(path, { method, data }));
  }

  /** A file sent as the only field of a form. */
  async upload(method: 'POST' | 'PUT', path: string, file: FileUpload): Promise<void> {
    await succeeded(await this.http.fetch(path, { method, multipart: { file } }));
  }

  /** Any request, for a test about what the API refuses: its status and its message, whatever they are. */
  async attempt(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, data?: unknown): Promise<{ status: number; message: unknown }> {
    const response = await this.http.fetch(path, { method, data });
    const answer = (await response.json().catch(() => null)) as { message?: unknown } | null;
    return { status: response.status(), message: answer?.message };
  }
}
