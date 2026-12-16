import { FailureWindow, FirstSubjects, MAX_SUBJECTS } from './failure-window';

const MINUTE = 60_000;

describe('FailureWindow', () => {
  it('is due once there are enough in the window, and says how many', () => {
    const window = new FailureWindow(3, 15 * MINUTE);

    expect(window.add('ana', 0)).toBeNull();
    expect(window.add('beto', 0)).toBeNull();
    expect(window.add('ana', MINUTE)).toBeNull();
    expect(window.add('ana', 2 * MINUTE)).toMatchObject({ count: 3 });
  });

  it('does not count the ones from before the window', () => {
    const window = new FailureWindow(3, 15 * MINUTE);
    window.add('ana', 0);
    window.add('ana', MINUTE);

    expect(window.add('ana', 15 * MINUTE)).toBeNull();
    expect(window.add('ana', 15 * MINUTE + 1)).toMatchObject({ count: 3 });
  });

  it('is due once in a window, however many more there are, and again after it', () => {
    const window = new FailureWindow(2, 15 * MINUTE);
    window.add('ana', 0);
    expect(window.add('ana', MINUTE)).toMatchObject({ count: 2, since: MINUTE });

    for (let minute = 2; minute < 16; minute++) expect(window.add('ana', minute * MINUTE)).toBeNull();
    expect(window.add('ana', 16 * MINUTE)).toMatchObject({ count: 15, since: 16 * MINUTE });
  });

  it('is due again at the next one when the alert was lost, and it is still the same alert', () => {
    const window = new FailureWindow(2, 15 * MINUTE);
    window.add('ana', 0);
    const due = window.add('ana', 1)!;
    // On its way to the database.
    expect(window.add('ana', 2)).toBeNull();
    due.lost();

    const again = window.add('ana', 3);
    expect(again).toMatchObject({ count: 4, since: 1 });
    again!.lost();
    // So long after that it is another one.
    window.add('ana', 20 * MINUTE);
    expect(window.add('ana', 21 * MINUTE)).toMatchObject({ count: 2, since: 21 * MINUTE });
  });

  it('follows a number of subjects and no more: the one that went longest without anything is forgotten', () => {
    const window = new FailureWindow(2, 15 * MINUTE, 2);
    window.add('ana', 0);
    window.add('beto', 1);
    expect(window.add('ana', 2)).not.toBeNull();
    window.add('carla', 3);

    expect(window.size).toBe(2);
    expect(window.add('ana', 4)).toBeNull();
    expect(window.add('beto', 5)).toBeNull();
  });
});

describe('FirstSubjects', () => {
  it('has the first ones of the window, always the same, and counts them all', () => {
    const subjects = new FirstSubjects(2, 15 * MINUTE);

    expect(['ana', 'beto', 'carla', 'ana', 'carla'].map((name) => subjects.has(name, 0))).toEqual([true, true, false, true, false]);
    expect(subjects.size).toBe(3);
  });

  it('has others as the ones of before leave the window', () => {
    const subjects = new FirstSubjects(1, 15 * MINUTE);
    expect(subjects.has('ana', 0)).toBe(true);
    expect(subjects.has('beto', MINUTE)).toBe(false);

    expect(subjects.has('carla', 15 * MINUTE)).toBe(true);
    expect(subjects.size).toBe(2);
    expect(subjects.has('beto', 16 * MINUTE)).toBe(false);
  });

  it('keeps a number of them and no more', () => {
    const subjects = new FirstSubjects(1, 15 * MINUTE);
    for (let i = 0; i < MAX_SUBJECTS + 3; i++) subjects.has(`198.51.100.${i}`, i);

    expect(subjects.size).toBe(MAX_SUBJECTS);
  });
});
