import { Logger } from '@nestjs/common';
import { inSpace, testStore } from '../common/testing';
import { DefaultSpaceLoader, currentSpaceId, defaultSpaceId, defaultSpaceIdOrNull, setDefaultSpaceId } from './current-space';
import { readDefaultSpaceId } from './default-space';
import type { DefaultSpaceReader } from './default-space';
import { allSpaces, asConsole, forUser, spaceContext, withSpace } from './space-context';
import type { TenantPrisma } from './tenant-prisma';

/** A client whose InstanceSetting holds `value` under defaultSpaceId (none if undefined), and whose spaces are `spaces` (not deleted). */
function fakeDb(value: unknown, spaces: number[] = []) {
  const findUnique = jest.fn(() => Promise.resolve(value === undefined ? null : { value }));
  const findFirst = jest.fn(({ where }: { where: { id: number; deletedAt: null } }) => Promise.resolve(spaces.includes(where.id) ? { id: where.id } : null));
  return { db: { instanceSetting: { findUnique }, space: { findFirst } }, findUnique, findFirst };
}

describe('readDefaultSpaceId', () => {
  it('answers the space InstanceSetting names, when it exists and is not deleted', async () => {
    const { db, findUnique, findFirst } = fakeDb(3, [3]);
    await expect(readDefaultSpaceId(db as unknown as DefaultSpaceReader)).resolves.toBe(3);
    expect(findUnique).toHaveBeenCalledWith({ where: { key: 'defaultSpaceId' }, select: { value: true } });
    expect(findFirst).toHaveBeenCalledWith({ where: { id: 3, deletedAt: null }, select: { id: true } });
  });

  it.each([
    ['no row', undefined],
    ['a text', '1'],
    ['zero', 0],
    ['a fraction', 1.5],
    ['an object', { id: 1 }],
  ])('answers null, never the id 1, for %s', async (_, value) => {
    const { db, findFirst } = fakeDb(value, [1]);
    await expect(readDefaultSpaceId(db as unknown as DefaultSpaceReader)).resolves.toBeNull();
    expect(findFirst).not.toHaveBeenCalled();
  });

  it('answers null when the space it names does not exist or was deleted', async () => {
    const { db } = fakeDb(2, [1]);
    await expect(readDefaultSpaceId(db as unknown as DefaultSpaceReader)).resolves.toBeNull();
  });
});

describe('the default space', () => {
  afterEach(() => setDefaultSpaceId(undefined));

  it('throws before it was read, and is null for JwtGuard', () => {
    expect(() => defaultSpaceId()).toThrow('Todavía no se leyó el espacio por defecto');
    expect(defaultSpaceIdOrNull()).toBeNull();
  });

  it('is the one DefaultSpaceLoader read as the API started, without a context', async () => {
    const { db } = fakeDb(4, [4]);
    await new DefaultSpaceLoader(db as unknown as TenantPrisma).onModuleInit();
    expect(defaultSpaceId()).toBe(4);
    expect(defaultSpaceIdOrNull()).toBe(4);
  });

  it('without one, lets the API start, logs why and throws on each call', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    try {
      const { db } = fakeDb(undefined);
      await expect(new DefaultSpaceLoader(db as unknown as TenantPrisma).onModuleInit()).resolves.toBeUndefined();
      expect(error).toHaveBeenCalledWith(expect.stringContaining('No hay espacio por defecto'));
      expect(() => defaultSpaceId()).toThrow('La instalación no tiene espacio por defecto');
      expect(defaultSpaceIdOrNull()).toBeNull();
    } finally {
      error.mockRestore();
    }
  });

  // The default space is what JwtGuard gives a request, never what currentSpaceId answers by itself.
  it('is not the space of work without a context', () => {
    setDefaultSpaceId(1);
    expect(() => currentSpaceId()).toThrow('currentSpaceId() necesita el contexto de un espacio');
  });
});

describe('currentSpaceId', () => {
  it('throws without a context', () => {
    expect(() => currentSpaceId()).toThrow('currentSpaceId() necesita el contexto de un espacio y aquí no hay ninguno');
  });

  it('answers the space of the context', async () => {
    await expect(inSpace(3, () => currentSpaceId())).resolves.toBe(3);
    await expect(withSpace(5, () => currentSpaceId())).resolves.toBe(5);
  });

  it('keeps the space of each piece of work apart, at the same time', async () => {
    const answers = await Promise.all(
      [1, 2, 3, 4].map((space) =>
        withSpace(space, async () => {
          await new Promise((resolve) => setTimeout(resolve, 5 - space));
          return currentSpaceId();
        }),
      ),
    );
    expect(answers).toEqual([1, 2, 3, 4]);
  });

  it.each([
    ['a public route', () => spaceContext.run(testStore(null), () => currentSpaceId())],
    ['allSpaces', () => allSpaces(() => currentSpaceId())],
    ['forUser', () => forUser(2, () => currentSpaceId())],
    ['asConsole', () => asConsole(() => currentSpaceId())],
  ])('throws in a context without a space: %s', async (_, work) => {
    await expect(Promise.resolve().then(work)).rejects.toThrow('El contexto no tiene un espacio');
  });

  // What the types keep out, and a store filled from a header (phase 2) could still hold.
  it.each([
    ['undefined', undefined, 'undefined'],
    ['NaN', Number.NaN, 'NaN'],
    ['a text', '1', '"1"'],
    ['zero', 0, '0'],
  ])('throws in a context whose space is not an id: %s', (_, value, shown) => {
    const store = { ...testStore(1), spaceId: value as number };

    expect(() => spaceContext.run(store, () => currentSpaceId())).toThrow(`currentSpaceId(): el spaceId del contexto no es un id ni null (${shown})`);
  });
});
