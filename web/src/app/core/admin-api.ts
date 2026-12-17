import { HttpClient, HttpEventType } from '@angular/common/http';
import type { HttpEvent, HttpResponse } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { filter, map, tap } from 'rxjs';
import { answer } from './api';
import type { SpaceSummary, UserRole } from './api';
import type { ExportJob, ImportAnswers, ImportJob, ImportUpload, NewExport, ServerFile } from './space-transfer';

// The API of the console, for the superadmins. The same shapes as api/src/admin/admin.dto.ts, where each
// one is explained: what changes there changes here.

type SpaceRef = Pick<SpaceSummary, 'id' | 'slug' | 'name' | 'status'>;

/** A space of the installation. */
export interface AdminSpace extends Omit<SpaceRef, 'status'> {
  /** `IMPORTING` while an import fills it: nobody is in it yet, and the API changes nothing of it until that ends. */
  status: SpaceRef['status'] | 'IMPORTING';
  createdAt: string;
  suspendedAt: string | null;
  /** It can be neither suspended nor deleted until another one is the default. */
  isDefault: boolean;
  /** It was deleted, and what it had is being taken out. Once that is done it leaves the list, and its slug is free. */
  deleting: boolean;
  members: number;
  cases: number;
}

/** Whether there is something to do in a space: not in one that is being deleted, nor while an import fills it. */
export const isOpen = ({ deleting, status }: AdminSpace): boolean => !deleting && status !== 'IMPORTING';

/** A space a user is in, and what they are there. */
export interface AdminMembership {
  space: SpaceRef;
  role: UserRole;
  /** False: an administrator of that space deactivated them there. */
  active: boolean;
}

/** Whether a membership lets its user in, unless they are a superadmin: not where they are deactivated, nor while the space is suspended (api/src/spaces/access.ts). */
export const letsIn = ({ active, space }: AdminMembership): boolean => active && space.status === 'ACTIVE';

/** A user of the installation, whatever spaces they are in. */
export interface AdminUser {
  id: number;
  username: string;
  name: string;
  /** False: out of every space. */
  active: boolean;
  /** False for a user without a password, until one is set. */
  canLogin: boolean;
  superadmin: boolean;
  /** The user of the MCP server of a space. */
  assistant: boolean;
  /** They have the password the console gave them, and have not changed it yet. */
  mustChangePassword: boolean;
  createdAt: string;
  memberships: AdminMembership[];
}

export interface AdminUsersPage {
  items: AdminUser[];
  /** How many there are in every page. */
  total: number;
  page: number;
  pageSize: number;
}

export interface NewAdminUser {
  username: string;
  name: string;
  password: string;
  superadmin?: boolean;
  /** Left out, they are in no space: only a superadmin can log in so. */
  membership?: { spaceId: number; roleId: number };
}

/** A space and the user its MCP server logs in with. */
export interface AdminAssistant {
  space: SpaceRef & { isDefault: boolean };
  /** The one of MCP_USERNAME and MCP_PASSWORD, which the API prepares each time it starts: nothing to make nor to change here. */
  fromEnv: boolean;
  /** Null: the space has none. */
  assistant: { id: number; username: string; name: string } | null;
  /** The username to propose for a new one, which nobody has. */
  suggestedUsername: string;
}

/** What an MCP server logs in with. The password is said once, as it is made: nobody can read it again. */
export interface AssistantCredentials {
  username: string;
  password: string;
  /** The slug of its space. */
  space: string;
}

/**
 * The calls of the console. Apart from Api, which every screen of a space brings along: these come
 * only with the console. No request names a space in a header (see authInterceptor): it goes in the path.
 */
@Injectable({ providedIn: 'root' })
export class AdminApi {
  private readonly http = inject(HttpClient);

  private get<T>(url: string, abort: AbortSignal, params: Record<string, string | number> = {}): Promise<T> {
    return answer(this.http.get<T>(`/api/admin/${url}`, { params }), abort);
  }

  /** A write, or a read that is part of one: nothing takes it back once it is sent. */
  private send<T>(method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, body?: unknown): Promise<T> {
    return answer(this.http.request<T>(method, `/api/admin/${url}`, { body }));
  }

  // Spaces
  /** Every one, the suspended ones and the ones being deleted too, in the order they were made. */
  spaces(abort: AbortSignal): Promise<AdminSpace[]> {
    return this.get('spaces', abort);
  }
  createSpace(input: { slug: string; name: string }): Promise<AdminSpace> {
    return this.send('POST', 'spaces', input);
  }
  updateSpace(id: number, input: { name?: string; status?: SpaceRef['status'] }): Promise<AdminSpace> {
    return this.send('PATCH', `spaces/${id}`, input);
  }
  setDefaultSpace(spaceId: number): Promise<AdminSpace> {
    return this.send('PUT', 'default-space', { spaceId });
  }
  /** `name` is the one of the space as the person typed it: the API checks it too. The space goes in the background (see `AdminSpace.deleting`). */
  deleteSpace(id: number, name: string): Promise<AdminSpace> {
    return this.send('DELETE', `spaces/${id}`, { name });
  }

  // Users
  /** The users whose username or name has the text `q`, by name. */
  users(query: { q: string; page: number; pageSize: number }, abort: AbortSignal): Promise<AdminUsersPage> {
    return this.get('users', abort, query);
  }
  createUser(input: NewAdminUser): Promise<AdminUser> {
    return this.send('POST', 'users', input);
  }
  updateUser(id: number, input: { name?: string; active?: boolean; superadmin?: boolean }): Promise<AdminUser> {
    return this.send('PATCH', `users/${id}`, input);
  }
  /** It ends their sessions, and they have to change it as they log in. */
  setPassword(id: number, password: string): Promise<AdminUser> {
    return this.send('POST', `users/${id}/password`, { password });
  }

  // Who is in each space
  /** Puts the user in the space with that role, or gives them that role if they are in it already. */
  putMember(spaceId: number, userId: number, roleId: number): Promise<unknown> {
    return this.send('PUT', `spaces/${spaceId}/members/${userId}`, { roleId });
  }
  removeMember(spaceId: number, userId: number): Promise<void> {
    return this.send('DELETE', `spaces/${spaceId}/members/${userId}`);
  }
  /** The roles of the space `spaceId`, the ones it made too: Administrador, Agente and the rest by name. Nobody goes in to it for them. */
  roles(spaceId: number): Promise<UserRole[]> {
    return this.send('GET', `spaces/${spaceId}/roles`);
  }

  // Assistants
  /** One entry for each space that is not being deleted, in the order the spaces were made. */
  assistants(abort: AbortSignal): Promise<AdminAssistant[]> {
    return this.get('assistants', abort);
  }
  createAssistant(spaceId: number, username: string): Promise<{ credentials: AssistantCredentials }> {
    return this.send('POST', `spaces/${spaceId}/assistant`, { username });
  }
  /** Another password for the assistant of the space. The MCP server that has the old one is out at once. */
  renewAssistantPassword(spaceId: number): Promise<{ credentials: AssistantCredentials }> {
    return this.send('POST', `spaces/${spaceId}/assistant/password`);
  }
  removeAssistant(spaceId: number): Promise<AdminAssistant> {
    return this.send('DELETE', `spaces/${spaceId}/assistant`);
  }

  // Taking a whole space out in a file
  /** The ones the server has, the last one first. */
  exports(abort: AbortSignal): Promise<ExportJob[]> {
    return this.get('exports', abort);
  }
  /** Begins to prepare a package: one at a time for the installation. */
  startExport(input: NewExport): Promise<ExportJob> {
    return this.send('POST', 'exports', input);
  }
  /** Cancels it, or deletes its package. */
  removeExport(id: string): Promise<void> {
    return this.send('DELETE', `exports/${id}`);
  }
  /** Where the browser downloads a package from by itself, with the cookie of the session: it can be several GB. */
  exportFileUrl(id: string): string {
    return `/api/admin/exports/${id}/file`;
  }

  // Making a space from a file
  /** The import there is, also the last one that ended, until somebody removes it. */
  currentImport(abort: AbortSignal): Promise<ImportJob | null> {
    return this.get('imports', abort);
  }
  /** Begins to read a file: one that was uploaded, or one of the import folder of the server, by its name. */
  openImport(source: { uploadId: string } | { file: string }): Promise<ImportJob> {
    return this.send('POST', 'imports', source);
  }
  unlockImport(id: string, passphrase: string): Promise<ImportJob> {
    return this.send('POST', `imports/${id}/passphrase`, { passphrase });
  }
  /** Makes the space. Refused, the import still waits for other answers. */
  startImport(id: string, answers: ImportAnswers): Promise<ImportJob> {
    return this.send('POST', `imports/${id}/start`, answers);
  }
  /** Cancels the import, or forgets it once it is over. An uploaded file goes with it. */
  removeImport(id: string): Promise<void> {
    return this.send('DELETE', `imports/${id}`);
  }
  /** What there is in the import folder of the server. */
  importFiles(abort: AbortSignal): Promise<ServerFile[]> {
    return this.get('imports/files', abort);
  }

  // The file of an import, in parts
  createImportUpload(file: { name: string; size: number }): Promise<ImportUpload> {
    return this.send('POST', 'imports/uploads', file);
  }
  importUpload(id: string): Promise<ImportUpload> {
    return this.send('GET', `imports/uploads/${id}`);
  }
  removeImportUpload(id: string): Promise<void> {
    return this.send('DELETE', `imports/uploads/${id}`);
  }
  /**
   * Sends the part `number`, and says through `sent` how many of its bytes are gone so far. Unlike any other
   * write it can be aborted: a part that got there all the same is one less to send.
   */
  sendImportPart(id: string, number: number, bytes: ArrayBuffer, abort: AbortSignal, sent: (bytes: number) => void): Promise<unknown> {
    const part = this.http.put<unknown>(`/api/admin/imports/uploads/${id}/parts/${number}`, bytes, {
      headers: { 'Content-Type': 'application/octet-stream' },
      observe: 'events',
      reportProgress: true,
    });
    return answer(
      part.pipe(
        tap((event) => {
          if (event.type === HttpEventType.UploadProgress) sent(event.loaded);
        }),
        filter((event: HttpEvent<unknown>): event is HttpResponse<unknown> => event.type === HttpEventType.Response),
        map(({ body }) => body),
      ),
      abort,
    );
  }
}
