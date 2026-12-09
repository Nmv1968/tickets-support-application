import { Priority, TicketStatus } from '@prisma/client';

export const STATUS_LABEL: Record<TicketStatus, string> = {
  UNRESOLVED: 'Sin resolver',
  PENDING: 'Pendiente',
  RESOLVED: 'Resuelto',
};

export const PRIORITY_LABEL: Record<Priority, string> = {
  LOW: 'Baja',
  MEDIUM: 'Media',
  HIGH: 'Alta',
  CRITICAL: 'Crítica',
};

export const PRIORITIES: Priority[] = ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'];
export const STATUSES: TicketStatus[] = ['UNRESOLVED', 'PENDING', 'RESOLVED'];

/**
 * How the dashboard and its reports name the cases that have no support type, and the ones that
 * have no module. No entry of those catalogs can be called so: its row would be told apart from
 * the row of the cases without one by nothing.
 */
export const NO_SUPPORT_TYPE = 'Sin tipo';
export const NO_MODULE = 'Sin módulo';

/**
 * Lowercase, no accents, single spaces. Stored next to searchable text and applied
 * to the query, so "corporacion" finds "CORPORACIÓN" whatever the database locale is.
 */
export function searchKey(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Value of `Ticket.searchText`. Every write of a case's company or description stores this next
 * to them: a case saved without it never shows up in the search box.
 */
export function ticketSearchKey(company: string, description: string): string {
  return searchKey(`${company} ${description}`);
}

/** Value of `TicketNote.searchText`. Every write of an observation's text stores this next to it. */
export function noteSearchKey(text: string): string {
  return searchKey(text);
}

/** Name of a module as people read it everywhere: "Ventas > Facturas" for a submodule, "Ventas" for a top one. */
export function moduleFullName(module: { name: string; parent?: { name: string } | null }): string {
  return module.parent ? `${module.parent.name} > ${module.name}` : module.name;
}

/** Support types and responsibles in the order people read them everywhere: by name. */
export function byName<T extends { name: string }>(types: T[]): T[] {
  return [...types].sort((a, b) => a.name.localeCompare(b.name, 'es'));
}

/**
 * Some support types, or some responsibles, as one text, the way every place writes them: their
 * names in alphabetical order and separated by commas ("Capacitación, Falla del sistema", "Ana,
 * Luis"). The "Tipos de soporte" and "Responsable" cells of the exports and the history of a case
 * say them so, and the import reads the cells back.
 */
export function namesText(entries: { name: string }[]): string {
  return byName(entries)
    .map((entry) => entry.name)
    .join(', ');
}

/**
 * The code people know a case by: "SOP-00012" for the case number 12 of its space. Made of
 * `Ticket.number`, never of the id: while a space numbers its cases by id the two are the same, and
 * from the second space on they are not (docs/multi-tenant.md 3.9).
 */
export function ticketCode(number: number): string {
  return `SOP-${String(number).padStart(5, '0')}`;
}

/**
 * The case number a code names, or null for a text that is not a code. Reads it the way people write
 * it: "SOP-00012", "sop-12", "SOP12", "00012" or "12", with spaces around. The search box and the
 * route of a case by its code (`GET /tickets/by-code/:code`) read it so. No case has the number 0.
 */
export function parseTicketCode(text: string): number | null {
  const match = /^(?:sop-?)?0*(\d{1,9})$/i.exec(text.trim());
  const number = match ? Number(match[1]) : 0;
  return number > 0 ? number : null;
}

/** Case dates are calendar dates: stored at UTC midnight and exchanged as `YYYY-MM-DD`. */
export function parseDateOnly(value: string): Date {
  return new Date(`${value}T00:00:00.000Z`);
}

export function formatDateOnly(value: Date): string {
  return value.toISOString().slice(0, 10);
}

/**
 * True only for a day that exists, written `YYYY-MM-DD`. The shape alone is not enough:
 * "2026-13-45" has it, and JavaScript quietly reads "2026-02-30" as March 2nd.
 */
export function isDateOnly(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = parseDateOnly(value);
  return !Number.isNaN(date.getTime()) && formatDateOnly(date) === value;
}

/** True for a time of day written `HH:mm` on the 24-hour clock, from 00:00 to 23:59. */
export function isTimeOnly(value: unknown): value is string {
  return typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
}

/** `DD/MM/YYYY` for exports. */
export function formatDateEs(value: Date | null | undefined): string {
  if (!value) return '';
  const [y, m, d] = formatDateOnly(value).split('-');
  return `${d}/${m}/${y}`;
}

/** `DD/MM/YYYY` of a moment in time, in the server's time zone. For timestamps, not for case dates. */
export function formatMomentEs(value: Date | null | undefined): string {
  if (!value) return '';
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${pad(value.getDate())}/${pad(value.getMonth() + 1)}/${value.getFullYear()}`;
}

export function todayDateOnly(now: Date = new Date()): Date {
  // Local calendar day of the server (TZ env), kept as a UTC-midnight date.
  return new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));
}
