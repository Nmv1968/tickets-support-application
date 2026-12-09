import { Logger } from '@nestjs/common';
import type { PrismaService } from '../prisma.service';
import { DefaultSpaceLoader, currentSpaceId, setCurrentSpaceId } from './current-space';
import { readDefaultSpaceId } from './default-space';
import type { DefaultSpaceReader } from './default-space';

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

describe('currentSpaceId', () => {
  afterEach(() => setCurrentSpaceId(undefined));

  it('throws before the default space was read', () => {
    expect(() => currentSpaceId()).toThrow('Todavía no se leyó el espacio por defecto');
  });

  it('answers the default space DefaultSpaceLoader read as the API started', async () => {
    const { db } = fakeDb(4, [4]);
    await new DefaultSpaceLoader(db as unknown as PrismaService).onModuleInit();
    expect(currentSpaceId()).toBe(4);
  });

  it('without a default space, lets the API start, logs why and throws on each call', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    try {
      const { db } = fakeDb(undefined);
      await expect(new DefaultSpaceLoader(db as unknown as PrismaService).onModuleInit()).resolves.toBeUndefined();
      expect(error).toHaveBeenCalledWith(expect.stringContaining('No hay espacio por defecto'));
      expect(() => currentSpaceId()).toThrow('La instalación no tiene espacio por defecto');
    } finally {
      error.mockRestore();
    }
  });

  it('answers what a unit test sets', () => {
    setCurrentSpaceId(1);
    expect(currentSpaceId()).toBe(1);
  });
});
