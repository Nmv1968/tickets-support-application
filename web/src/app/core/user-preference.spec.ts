import type { HttpTestingController } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { httpTestBed } from '../testing/http';
import { nextTask } from '../testing/screen';
import { memberOf, sessionUser } from '../testing/users';
import type { SessionUser } from './api';
import { Auth } from './auth';
import { UserPreference } from './user-preference';

// What a screen does with a preference is in tickets.spec.ts. Here, where this browser keeps the copy
// that makes the first paint right: one for each person in each space.
describe('UserPreference, the copy of this browser', () => {
  let http: HttpTestingController;

  beforeEach(() => (http = httpTestBed()));

  afterEach(() => {
    http.verify();
    for (const key of Object.keys(localStorage)) if (key.startsWith('st.prueba.')) localStorage.removeItem(key);
  });

  const readNumber = (stored: unknown): number | null => (typeof stored === 'number' ? stored : null);

  /** The preference as a screen of `user` has it at its first paint, before the server answers. */
  function firstPaint(user: SessionUser | null): UserPreference<number> {
    TestBed.inject(Auth).user.set(user);
    return TestBed.runInInjectionContext(() => new UserPreference<number>('prueba.filas', 0, readNumber));
  }

  /** What the server has of it. */
  async function answer(value: number | null): Promise<void> {
    http.expectOne({ method: 'GET', url: '/api/preferences/prueba.filas' }).flush({ value });
    await nextTask();
  }

  it('is of the person in the space they are in', async () => {
    const inNorte = firstPaint(memberOf('norte'));
    await answer(25);
    expect(inNorte.value()).toBe(25);
    expect(localStorage.getItem('st.prueba.filas.11.1')).toBe('25');

    // The next time, before the server answers. And not in their other space, nor for anyone else.
    expect(firstPaint(memberOf('norte')).value()).toBe(25);
    await answer(25);
    expect(firstPaint(memberOf('sur')).value()).toBe(0);
    await answer(null);
    expect(firstPaint(memberOf('norte', { id: 2 })).value()).toBe(0);
    await answer(null);
  });

  // What each person had chosen before there were spaces is still right at the first paint after the update.
  describe('from before there were spaces', () => {
    beforeEach(() => localStorage.setItem('st.prueba.filas.1', '50'));

    it('is taken over, once, where there is a single space', async () => {
      expect(firstPaint(sessionUser()).value()).toBe(50);
      await answer(null);
      expect(localStorage.getItem('st.prueba.filas.1.1')).toBe('50');
      expect(localStorage.getItem('st.prueba.filas.1')).toBeNull();
    });

    it('does not take the place of a newer one', async () => {
      localStorage.setItem('st.prueba.filas.1.1', '100');
      expect(firstPaint(sessionUser()).value()).toBe(100);
      await answer(null);
      expect(localStorage.getItem('st.prueba.filas.1')).toBeNull();
    });

    // It was of the first space, and nothing in this browser says which one that is.
    it('is nobody knows whose where there are several: the server says what each one has', async () => {
      expect(firstPaint(memberOf('norte')).value()).toBe(0);
      await answer(25);
      expect(localStorage.getItem('st.prueba.filas.1')).toBe('50');
      expect(localStorage.getItem('st.prueba.filas.11.1')).toBe('25');
    });

    it('is used as it is while the server has not said which space the session is in', async () => {
      expect(firstPaint(sessionUser({ space: null })).value()).toBe(50);
      await answer(null);
      expect(localStorage.getItem('st.prueba.filas.1')).toBe('50');
    });
  });

  it('is not kept without anyone to keep it for', async () => {
    const preference = firstPaint(null);
    await answer(25);
    expect(preference.value()).toBe(25);
    expect(Object.keys(localStorage).filter((key) => key.startsWith('st.prueba.'))).toEqual([]);
  });
});
