import type { SessionUser } from '../spaces/access';
import { currentSpaceId } from '../spaces/current-space';
import type { Asker, AuthUser } from './auth';
import { FILE_WAIT_MS, FileQueue, MAX_FILES } from './file-queue';
import { TooManyAttemptsException } from './retry-after';
import { fakeTenantPrisma, inSpace, memberOf, spaceOf, spaceTable, storedSpace, storedUser, testUser } from './testing';

/** A work that says when it starts, and ends when the test says so. */
function work(started: string[], name: string) {
  let end!: (error?: Error) => void;
  const ended = new Promise<string>((resolve, reject) => (end = (error) => (error ? reject(error) : resolve(name))));
  return {
    end,
    run: () => {
      started.push(`${name} en ${currentSpaceId()}`);
      return ended;
    },
  };
}
const turns = () => new Promise((resolve) => setTimeout(resolve, 10));

/** An agent of the spaces 1 and 2, as stored. */
const agent = (changes: Partial<SessionUser> = {}): SessionUser => storedUser({ memberships: [memberOf(1), memberOf(2)], ...changes });

/** A queue over a database with `account.stored` as the user of every session: a test changes it while something waits. */
function queueOn(stored: SessionUser | null = agent()) {
  const account = { stored };
  const db = fakeTenantPrisma({ user: { findUnique: jest.fn(() => Promise.resolve(account.stored)) }, space: spaceTable(storedSpace(1), storedSpace(2)) });
  const queue = new FileQueue(db.client);
  /** Asks for a file of the space `spaceId`, from a route that needs 'exportar'. */
  const ask = <T>(spaceId: number, run: (user: AuthUser) => Promise<T>, left = () => false): Promise<T> => {
    const user = testUser({ role: 'AGENT', space: spaceOf(spaceId) });
    const asker: Asker = { user, session: { sub: user.id, ver: 0 }, required: { for: 'all', permissions: ['exportar'] }, left };
    return inSpace(spaceId, () => queue.run(asker, run));
  };
  return { account, ask };
}

describe('FileQueue', () => {
  it('does one work at a time, in the order they came, each in its own space', async () => {
    const { ask } = queueOn();
    const started: string[] = [];
    const [a, b, c] = ['a', 'b', 'c'].map((name) => work(started, name));

    const answers = [ask(1, a.run), ask(2, b.run), ask(1, c.run)];
    b.end();
    await turns();
    expect(started).toEqual(['a en 1']);

    a.end();
    await turns();
    expect(started).toEqual(['a en 1', 'b en 2', 'c en 1']);

    c.end();
    await expect(Promise.all(answers)).resolves.toEqual(['a', 'b', 'c']);
  });

  it('goes on with the next one when a work fails, and tells its failure to whoever asked for it', async () => {
    const { ask } = queueOn();
    const started: string[] = [];
    const [a, b] = ['a', 'b'].map((name) => work(started, name));
    const [first, second] = [ask(1, a.run), ask(1, b.run)];

    a.end(new Error('sin memoria'));
    b.end();

    await expect(first).rejects.toThrow('sin memoria');
    await expect(second).resolves.toBe('b');
  });

  it(`takes ${MAX_FILES} of a space, refuses one more without doing it, and leaves the other spaces theirs`, async () => {
    const { ask } = queueOn();
    const started: string[] = [];
    const works = Array.from({ length: MAX_FILES }, (_, index) => work(started, String(index)));
    const asked = works.map(({ run }) => ask(1, run));
    const tooMany = jest.fn();

    const refused = ask(1, tooMany);

    await expect(refused).rejects.toBeInstanceOf(TooManyAttemptsException);
    await expect(refused).rejects.toThrow(`El equipo ya tiene ${MAX_FILES} archivos en proceso. Espera a que termine alguno e intenta de nuevo.`);
    expect(tooMany).not.toHaveBeenCalled();
    const other = ask(2, () => Promise.resolve('otro'));
    works.forEach(({ end }) => end());
    await Promise.all(asked);
    await expect(other).resolves.toBe('otro');
    // The places are given back.
    await expect(ask(1, () => Promise.resolve('después'))).resolves.toBe('después');
  });

  it('makes the file of another space wait for one of a space that asks without end, and not for all', async () => {
    const { ask } = queueOn();
    const started: string[] = [];
    const works = Array.from({ length: MAX_FILES }, (_, index) => work(started, String(index)));
    const asked = works.map(({ run }) => ask(1, run));
    const other = ask(2, () => Promise.resolve('otro'));

    works[0].end();

    await expect(other).resolves.toBe('otro');
    expect(started).not.toContain('2 en 1');
    works.forEach(({ end }) => end());
    await Promise.all(asked);
  });

  // With many spaces at it, the turns of all of them may be longer than that.
  it('refuses one before nginx stops waiting for its answer, with time left for the ones that begin', async () => {
    const { ask } = queueOn();
    const first = work([], 'primero');
    const ahead = ask(1, first.run);
    jest.useFakeTimers();
    try {
      const done = jest.fn();
      const late = ask(2, done).catch((error: unknown) => error);

      jest.advanceTimersByTime(FILE_WAIT_MS);

      const refused = await late;
      expect(refused).toBeInstanceOf(TooManyAttemptsException);
      expect(refused).toMatchObject({ message: 'El servidor tiene muchos archivos en proceso y no le llegó el turno al tuyo. Intenta de nuevo en unos minutos.' });
      expect(done).not.toHaveBeenCalled();
      // proxy_read_timeout of web/nginx.conf, and the time of a process of its own (limited-process.ts).
      expect(FILE_WAIT_MS + 30_000).toBeLessThan(180_000);
    } finally {
      jest.useRealTimers();
    }
    first.end();
    await ahead;
  });

  // The wait may be of minutes, and the guards looked at who asks before it.
  describe('when the turn comes', () => {
    /** Asks for a file of the space 1 behind another one, stores `now` while it waits, and answers how it ended and whether it was done. */
    async function waiting(now: SessionUser | null) {
      const { account, ask } = queueOn();
      const first = work([], 'primero');
      const done = jest.fn((user: AuthUser) => Promise.resolve(user));
      const ahead = ask(1, first.run);
      const asked = ask(1, done).catch((error: unknown) => error);
      await turns();
      account.stored = now;
      first.end();
      await ahead;
      const answer = await asked;
      // Whatever came of it, the next one goes on.
      account.stored = agent();
      await expect(ask(1, () => Promise.resolve('siguiente'))).resolves.toBe('siguiente');
      return { answer, done };
    }
    const reader = { id: 9, name: 'Lectura', systemKey: null, permissions: ['CASOS_VER' as const] };

    it.each([
      ['was taken out of the space', agent({ memberships: [memberOf(2)] }), 404],
      ['was taken out of the only space they were in', agent({ memberships: [] }), 401],
      ['is in a space that was suspended', agent({ memberships: [memberOf(1, 'AGENT', { space: storedSpace(1, { status: 'SUSPENDED' }) }), memberOf(2)] }), 404],
      ['has a role that no longer lets do it', agent({ memberships: [memberOf(1, 'AGENT', { role: reader })] }), 403],
      ['had their sessions ended', agent({ tokenVersion: 1 }), 401],
      ['has to change their password', agent({ mustChangePassword: true }), 403],
      ['was deactivated', agent({ active: false }), 401],
      ['is no longer there', null, 401],
    ])('refuses the one of who %s, without doing it, as the guards would', async (_what, now, status) => {
      const { answer, done } = await waiting(now);

      expect(answer).toMatchObject({ status });
      expect(done).not.toHaveBeenCalled();
    });

    it('does not take for theirs another space that has the slug of theirs by then', async () => {
      const { answer, done } = await waiting(agent({ memberships: [memberOf(3, 'AGENT', { space: storedSpace(3, { slug: 'espacio-1' }) })] }));

      expect(answer).toMatchObject({ status: 404 });
      expect(done).not.toHaveBeenCalled();
    });

    it('does the others, with who they are by then', async () => {
      const { answer } = await waiting(agent({ memberships: [memberOf(1, 'ADMIN')] }));

      expect(answer).toMatchObject({ id: 1, role: 'ADMIN' });
      expect((answer as AuthUser).permissions).toContain('usuarios.gestionar');
    });
  });
});
