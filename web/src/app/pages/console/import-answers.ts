import { computed, signal } from '@angular/core';
import type { Signal, WritableSignal } from '@angular/core';
import type { AdminUser } from '../../core/admin-api';
import type { ImportPreview, PreviewUser, UserAction, UserAnswer } from '../../core/space-transfer';
import { USERNAME_PROBLEM, isUsername } from './new-user-dialog';

/** The text of each thing that can be done with a user of the file. */
export const ACTIONS: readonly { id: UserAction; label: string }[] = [
  { id: 'create', label: 'Crear' },
  { id: 'link', label: 'Vincular a' },
  { id: 'createInactive', label: 'Crear sin acceso' },
];

/** Whose username is taken here, who worked in the space, and who only wrote something in it: in the order the form shows them. */
const GROUPS = ['decide', 'members', 'authors'] as const;
type UserGroup = (typeof GROUPS)[number];

/** A user of the file, with what the person chose for them so far. */
export interface UserRow {
  readonly user: PreviewUser;
  readonly group: UserGroup;
  /** Null until it is chosen. */
  readonly action: WritableSignal<UserAction | null>;
  /** Of the account to make, as it is typed. */
  readonly username: WritableSignal<string>;
  /** The account of this installation to link. */
  readonly userId: WritableSignal<number | null>;
}

/** What is wrong with a row, and the field that says so. */
export interface RowProblem {
  field: 'action' | 'username' | 'account';
  message: string;
}

/** The users of an import, which the person decides one by one: nobody else can say who is the same person (docs/multi-tenant.md 6.2). */
export interface ImportAnswersDraft {
  readonly rows: readonly UserRow[];
  /** How many have nothing chosen yet. */
  readonly undecided: Signal<number>;
  /** What is wrong, by the `sourceId` of each user, once `check` was called and until it is right. */
  readonly problems: Signal<ReadonlyMap<number, RowProblem>>;
  /** The ones that can be the assistant of the new space: an assistant is of one space, so no account that is there already. */
  readonly candidates: Signal<readonly UserRow[]>;
  readonly assistant: Signal<number | null>;
  chooseAssistant(sourceId: number | null): void;
  /** Links everybody whose username is taken to the account that has it. */
  linkAll(): void;
  /** The first row that cannot be sent as it is. Undefined when they all can. */
  check(): UserRow | undefined;
  answers(): UserAnswer[];
}

const groupOf = ({ suggestion, state }: PreviewUser): UserGroup => (suggestion.action === null ? 'decide' : state === 'author' ? 'authors' : 'members');

/** The username as the API stores it. */
const loginName = (username: string): string => username.trim().toLowerCase();

/** Whether what was chosen for them is what the preview proposed, or the account that has their username. */
const asProposed = ({ user, action, username, userId }: UserRow): boolean => (action() === 'link' ? userId() === user.taken?.id : loginName(username()) === user.suggestion.username);

/** Whether the account with their username may be linked to them. */
export const canLink = ({ taken }: PreviewUser): boolean => !!taken && !taken.assistant;

/** `accounts`: every one of the installation, undefined until they are read; the API checks again what is sent. */
export function importAnswers(preview: ImportPreview, accounts: () => readonly AdminUser[] | undefined): ImportAnswersDraft {
  const everybody = preview.users.map(
    (user): UserRow => ({
      user,
      group: groupOf(user),
      action: signal(user.suggestion.action),
      username: signal(user.suggestion.username),
      userId: signal(canLink(user) ? user.taken!.id : null),
    }),
  );
  const rows = GROUPS.flatMap((group) => everybody.filter((row) => row.group === group));
  const tried = signal(false);
  const taken = computed(() => new Set(accounts()?.map(({ username }) => loginName(username)) ?? preview.users.flatMap((user) => (user.taken ? [user.taken.username] : []))));

  const problems = computed((): ReadonlyMap<number, RowProblem> => {
    const found = new Map<number, RowProblem>();
    if (!tried()) return found;
    const usernames = new Set<string>();
    const linked = new Set<number>();
    // Of two that clash, the one that says it is the one the person changed.
    for (const row of [...rows].sort((a, b) => Number(asProposed(b)) - Number(asProposed(a)))) {
      const problem = problemOf(row, usernames, linked, taken());
      if (problem) found.set(row.user.sourceId, problem);
    }
    return found;
  });

  const candidates = computed(() => rows.filter(({ action }) => action() === 'create'));
  const chosen = signal(rows.find(({ user }) => user.assistant)?.user.sourceId ?? null);
  return {
    rows,
    undecided: computed(() => rows.filter(({ action }) => action() === null).length),
    problems,
    candidates,
    assistant: computed(() => (candidates().some(({ user }) => user.sourceId === chosen()) ? chosen() : null)),
    chooseAssistant: (sourceId) => chosen.set(sourceId),
    linkAll() {
      for (const { user, action, userId } of rows) {
        if (!canLink(user)) continue;
        action.set('link');
        userId.set(user.taken!.id);
      }
    },
    check() {
      tried.set(true);
      return rows.find(({ user }) => problems().has(user.sourceId));
    },
    answers: () =>
      rows.map(({ user: { sourceId }, action, username, userId }): UserAnswer => {
        const chosen = action()!;
        return chosen === 'link' ? { sourceId, action: chosen, userId: userId()! } : { sourceId, action: chosen, username: loginName(username()) };
      }),
  };
}

/** What is wrong with a row after the ones before it, whose usernames and accounts are in `usernames` and `linked`. */
function problemOf(row: UserRow, usernames: Set<string>, linked: Set<number>, taken: ReadonlySet<string>): RowProblem | undefined {
  const action = row.action();
  if (action === null) return { field: 'action', message: 'Elige qué hacer.' };
  if (action === 'link') {
    const userId = row.userId();
    if (userId === null) return { field: 'account', message: 'Elige la cuenta.' };
    if (linked.has(userId)) return { field: 'account', message: 'Otro usuario del archivo ya está vinculado a esa cuenta.' };
    linked.add(userId);
    return undefined;
  }
  const username = loginName(row.username());
  if (!isUsername(username)) return { field: 'username', message: USERNAME_PROBLEM };
  if (taken.has(username)) return { field: 'username', message: 'Ese usuario ya existe aquí. Escribe otro, o vincúlalo a esa cuenta.' };
  if (usernames.has(username)) return { field: 'username', message: 'Otro usuario del archivo ya se llama así.' };
  usernames.add(username);
  return undefined;
}
