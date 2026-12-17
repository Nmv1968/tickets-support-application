import { signal } from '@angular/core';
import type { AdminUser } from '../../core/admin-api';
import { adminUser } from '../../testing/admin';
import { importPreview, previewUser, takenUser } from '../../testing/transfers';
import { importAnswers } from './import-answers';
import type { ImportAnswersDraft, UserRow } from './import-answers';

describe('importAnswers', () => {
  const accounts = signal<AdminUser[] | undefined>([adminUser(), adminUser({ id: 8, username: 'Sofia', name: 'Sofía' })]);
  const row = (draft: ImportAnswersDraft, sourceId: number): UserRow => draft.rows.find(({ user }) => user.sourceId === sourceId)!;

  it('starts with what the API proposes, with the ones to decide first, and answers for each user', () => {
    const draft = importAnswers(
      importPreview({ users: [previewUser(1), takenUser(2), previewUser(3, { username: 'iris', state: 'author', suggestion: { action: 'createInactive', username: 'iris' } })] }),
      accounts,
    );
    expect(draft.rows.map(({ user, group, action }) => [user.sourceId, group, action()])).toEqual([
      [2, 'decide', null],
      [1, 'members', 'create'],
      [3, 'authors', 'createInactive'],
    ]);
    expect(draft.undecided()).toBe(1);
    expect(draft.problems().size).toBe(0);

    expect(draft.check()).toBe(row(draft, 2));
    expect(draft.problems().get(2)).toEqual({ field: 'action', message: 'Elige qué hacer.' });
    row(draft, 2).action.set('link');
    expect([draft.undecided(), draft.check()]).toEqual([0, undefined]);
    row(draft, 1).username.set(' Marta.Q ');
    expect(draft.answers()).toEqual([
      { sourceId: 2, action: 'link', userId: 7 },
      { sourceId: 1, action: 'create', username: 'marta.q' },
      { sourceId: 3, action: 'createInactive', username: 'iris' },
    ]);
  });

  it('says which username cannot be, and which account was chosen twice', () => {
    const draft = importAnswers(importPreview({ users: [previewUser(1), previewUser(2, { username: 'pedro' }), takenUser(3), takenUser(4)] }), accounts);
    const problem = (sourceId: number): string | undefined => {
      draft.check();
      return draft.problems().get(sourceId)?.message;
    };
    row(draft, 1).username.set('ñu');
    expect(problem(1)).toBe('De 3 a 40 caracteres: letras sin tildes, números, punto y guion.');
    row(draft, 1).username.set('SOFIA');
    expect(problem(1)).toBe('Ese usuario ya existe aquí. Escribe otro, o vincúlalo a esa cuenta.');
    row(draft, 1).username.set('pedro');
    // On the one that was changed, and not on the one after it.
    expect([problem(1), problem(2)]).toEqual(['Otro usuario del archivo ya se llama así.', undefined]);

    draft.linkAll();
    expect([problem(3), problem(4)]).toEqual([undefined, 'Otro usuario del archivo ya está vinculado a esa cuenta.']);
    row(draft, 4).userId.set(null);
    expect(problem(4)).toBe('Elige la cuenta.');
  });

  it('checks the usernames of the preview while the accounts are not here', () => {
    const draft = importAnswers(importPreview({ users: [takenUser(1)] }), () => undefined);
    row(draft, 1).action.set('create');
    expect(draft.check()).toBeUndefined();
    row(draft, 1).username.set('luis');
    expect(draft.check()).toBe(row(draft, 1));
  });

  // An assistant is of one space.
  it('links nobody to the assistant of another space, and takes as the assistant only who is made', () => {
    const draft = importAnswers(importPreview({ users: [previewUser(1, { assistant: true }), previewUser(2, { username: 'pedro' }), takenUser(3, { assistant: true })] }), accounts);
    expect(row(draft, 3).userId()).toBeNull();
    draft.linkAll();
    expect(row(draft, 3).action()).toBeNull();

    expect(draft.assistant()).toBe(1);
    expect(draft.candidates().map(({ user }) => user.sourceId)).toEqual([1, 2]);
    row(draft, 1).action.set('createInactive');
    expect(draft.assistant()).toBeNull();
    draft.chooseAssistant(2);
    expect(draft.assistant()).toBe(2);
    draft.chooseAssistant(null);
    expect(draft.assistant()).toBeNull();
  });
});
