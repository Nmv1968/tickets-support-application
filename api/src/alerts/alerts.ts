// What the API gives notice of (docs/multi-tenant.md 10.9), and how it is said. The rows are in `Alert`,
// next to the one of the audit each comes from, which says everything there is of it.

/** Failed logins in a window of time: `failures` in the last `minutes`. */
type Failures = { failures: number; minutes: number };

/** Whose the failed logins are: of a user who exists, of a name nobody has, or of an address, whatever the names. */
export type FailureSubject = 'users' | 'unknownUsers' | 'addresses';

/** Each kind of alert with the shape of its details. Who did it is in the columns of the row. */
export interface AlertDetails {
  /** With the name of one user. One that nobody has is never written, only its length: it may be anything, a password included (`AttemptedName`). */
  'login.user_failures': Failures & ({ username: string } | { usernameLength: number });
  /** From one address, whatever the names. */
  'login.address_failures': Failures & { address: string };
  /** So many addresses, or users, got to `failures` that not all of them have an alert of their own: how many there are. */
  'login.many_failures': Failures & { of: FailureSubject; count: number };
  /** A superadmin went in to a space they are not a member of. */
  'space.entered': Record<string, never>;
  'superadmin.granted': { username: string };
  'superadmin.revoked': { username: string };
  'space.suspended': { slug: string; name: string };
  'space.deleted': { slug: string; name: string; members: number; cases: number };
  /** A whole copy of a space went out in a file (docs/multi-tenant.md 10.9). */
  'space.exported': { slug: string; name: string; cases: number; passwords: boolean };
}

export type AlertKind = keyof AlertDetails;

/**
 * Who each kind is for: `space`, the administrators of the space; `global`, the superadmins; `both`, the
 * superadmins, with a copy for the administrators of the spaces it is about. The console shows the
 * superadmins the ones of `space` too, and no copy.
 */
export const ALERT_SCOPES: Readonly<Record<AlertKind, 'space' | 'global' | 'both'>> = {
  'login.user_failures': 'both',
  'login.address_failures': 'global',
  'login.many_failures': 'global',
  'space.entered': 'space',
  'superadmin.granted': 'global',
  'superadmin.revoked': 'global',
  'space.suspended': 'both',
  // Its administrators are out of it, and the copy would go with the space.
  'space.deleted': 'global',
  'space.exported': 'both',
};

/** How the kinds of the failed logins start: the ones somebody without an account can cause. */
export const LOGIN_KINDS = 'login.';

/** The kinds whose rows are of a space and have no other: the console lists them next to the global ones. */
export const SPACE_KINDS = (Object.keys(ALERT_SCOPES) as AlertKind[]).filter((kind) => ALERT_SCOPES[kind] === 'space');

/** An alert before it is written. */
export type AlertDraft = {
  [Kind in AlertKind]: {
    kind: Kind;
    details: AlertDetails[Kind];
    /** Null for what nobody who had logged in did. */
    actor: { id: number | null; username: string } | null;
    /** With the same one, the alert is written once. */
    dedupeKey: string | null;
  };
}[AlertKind];

/** The space an alert is about, as whoever reads the alert knows it. */
export interface AlertSpace {
  id: number;
  slug: string;
  name: string;
}

/** An alert as the database has it. Its kind may be of a later version. */
export interface StoredAlert {
  id: number;
  createdAt: Date;
  kind: string;
  actorUserId: number | null;
  actorUsername: string | null;
  details: unknown;
  space: AlertSpace | null;
}

type Said = Record<string, unknown>;
const text = (value: unknown): string => (typeof value === 'string' || typeof value === 'number' ? String(value) : '…');
const count = (value: unknown, one: string, many: string): string => `${text(value)} ${value === 1 ? one : many}`;
const failures = (details: Said): string => `${count(details.failures, 'ingreso fallido', 'ingresos fallidos')} en ${count(details.minutes, 'minuto', 'minutos')}`;

/** The subjects of `login.many_failures`, each of them, and the few with an alert of their own. */
const MANY: Record<FailureSubject, [subjects: string, each: string, named: string]> = {
  users: ['usuarios', 'cada uno', 'los primeros'],
  unknownUsers: ['nombres de usuario que no existen', 'cada uno', 'los primeros'],
  addresses: ['direcciones', 'cada una', 'las primeras'],
};

const SENTENCES: Record<AlertKind, (details: Said, who: string, space: string) => string> = {
  'login.user_failures': (details) =>
    `${failures(details)} con ${
      'username' in details ? `el usuario «${text(details.username)}»` : `un usuario que no existe (de ${count(details.usernameLength, 'carácter', 'caracteres')})`
    }.`,
  'login.address_failures': (details) => `${failures(details)} desde la dirección ${text(details.address)}.`,
  'login.many_failures': (details) => {
    const [subjects, each, named] = MANY[details.of as FailureSubject] ?? MANY.users;
    return `${text(details.count)} ${subjects} con al menos ${failures(details)} ${each}: puede ser un ataque. Solo ${named} tienen su propia alerta.`;
  },
  'space.entered': (_details, who, space) => `${who} entró como superadmin al espacio ${space}, del que no es miembro.`,
  'superadmin.granted': (details, who) => `${who} hizo superadmin a «${text(details.username)}».`,
  'superadmin.revoked': (details, who) => `${who} le quitó el superadmin a «${text(details.username)}».`,
  'space.suspended': (details, who) => `${who} suspendió el espacio «${text(details.name)}».`,
  'space.deleted': (details, who) =>
    `${who} eliminó el espacio «${text(details.name)}», con ${count(details.members, 'miembro', 'miembros')} y ${count(details.cases, 'caso', 'casos')}.`,
  // Without the word "espacio": the only team of an installation may export its own.
  'space.exported': (details, who) =>
    `${who} exportó una copia completa de los datos de «${text(details.name)}», con ${count(details.cases, 'caso', 'casos')}${details.passwords === true ? ' y las contraseñas de sus usuarios' : ''}.`,
};

/** What an alert says, for the bell, the console and the webhook alike. */
export function alertText({ kind, details, actorUserId, actorUsername, space }: Omit<StoredAlert, 'id' | 'createdAt'>): string {
  if (!Object.hasOwn(SENTENCES, kind)) return `Aviso «${kind}».`;
  const who = actorUserId === null ? 'El servidor' : `«${actorUsername}»`;
  return SENTENCES[kind as AlertKind]((details ?? {}) as Said, who, `«${space?.name ?? '…'}»`);
}
