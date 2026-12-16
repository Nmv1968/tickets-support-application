import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { answer } from './api';
import type { SpaceSummary } from './api';

// The audit as the API reads it out (api/src/audit/audit-reader.ts). What each action says is in audit-sentences.ts.

/** Who did something. `id` is null for the two who are no user: `system`, the server, and `anonymous`, somebody who had not logged in. */
export interface AuditActor {
  id: number | null;
  username: string;
}

/** A row of the audit. Its action may be one of a later version, and its details of an older one. */
export interface AuditRow {
  id: string;
  createdAt: string;
  action: string;
  actor: AuditActor & { asSuperadmin: boolean };
  /** What it was done to. `name`: the one an entry of a catalog has now, null for anything else and once it is gone. */
  target: { type: string; id: string; name: string | null } | null;
  details: Readonly<Record<string, unknown>> | null;
  ip: string | null;
  userAgent: string | null;
  /** Only in the console: the space it happened in, null for the whole installation. */
  space?: Pick<SpaceSummary, 'id' | 'slug' | 'name'> | null;
}

export interface AuditPage {
  /** The newest first. */
  items: AuditRow[];
  /** The `before` of the page after this one. Null: there is none. */
  next: string | null;
  /** Only in the console: what the table takes in the database. */
  tableBytes?: number;
}

/** The rows of the space of this tab, or the ones of every space and of the installation, for the console. */
export type AuditScope = 'space' | 'console';

/** What narrows the rows, each as its control holds it. Null or empty: that one is off. */
export interface AuditFilters {
  /** Days of this browser, `YYYY-MM-DD`, both included. */
  from: string;
  to: string;
  actor: number | 'system' | 'anonymous' | null;
  /** One of `auditActionOptions`, by its id. */
  action: string | null;
  /** Only in the console. `none`: what is of no space. */
  space: number | 'none' | null;
}

export const NO_AUDIT_FILTERS: AuditFilters = { from: '', to: '', actor: null, action: null, space: null };

/** What the API is asked for: moments, and not days, which are not the same ones everywhere; and the codes of the actions, any of them. */
export interface AuditQuery {
  from?: string;
  /** Not included. */
  to?: string;
  actor?: number | string;
  action?: string;
  space?: number | string;
  before?: string;
}

/** The moment the day `days` after `day` starts at, in this browser. */
export function startOfDay(day: string, days = 0): string {
  const [year, month, date] = day.split('-').map(Number);
  const start = new Date(2000, 0, 1);
  start.setFullYear(year, month - 1, date + days);
  return start.toISOString();
}

/** The reads of the audit: there is nothing else to do with it. */
@Injectable({ providedIn: 'root' })
export class AuditApi {
  private readonly http = inject(HttpClient);

  page(scope: AuditScope, query: AuditQuery, abort: AbortSignal): Promise<AuditPage> {
    return answer(this.http.get<AuditPage>(urlOf(scope), { params: { ...query } }), abort);
  }

  /** Who has rows, by name. */
  actors(scope: AuditScope, abort: AbortSignal): Promise<AuditActor[]> {
    return answer(this.http.get<AuditActor[]>(`${urlOf(scope)}/actors`), abort);
  }
}

const urlOf = (scope: AuditScope): string => (scope === 'console' ? '/api/admin/audit' : '/api/audit');
