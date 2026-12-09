import type { PrismaService } from '../prisma.service';
import { setCurrentSpaceId } from '../spaces/current-space';
import { SettingsController } from './settings.controller';
import { SettingsService } from './settings.service';

describe('reminder settings', () => {
  type Reminders = Parameters<SettingsController['saveReminders']>[0];

  beforeEach(() => setCurrentSpaceId(1));
  afterEach(() => setCurrentSpaceId(undefined));

  /** The controller and the real service over a fake database without stored settings. */
  const setup = () => {
    const db = { setting: { findUnique: jest.fn().mockResolvedValue(null), upsert: jest.fn().mockResolvedValue({}) } };
    return { db, controller: new SettingsController(new SettingsService(db as unknown as PrismaService)) };
  };

  // The checks of the request body let a null through. Stored, it turned the reminder off until the API restarted.
  it('reads a null as "not sent": nothing is stored and the reminders stay as they were', async () => {
    const { db, controller } = setup();

    await controller.saveReminders({ staleHours: null, promiseSoonDays: null } as unknown as Reminders);

    expect(db.setting.upsert).not.toHaveBeenCalled();
    expect(await controller.reminders()).toEqual({ staleHours: 48, promiseSoonDays: 0 });
  });

  it('stores only the reminder that is sent, in the space of the request', async () => {
    const { db, controller } = setup();

    await controller.saveReminders({ promiseSoonDays: 3 });

    expect(db.setting.upsert).toHaveBeenCalledTimes(1);
    expect(db.setting.upsert).toHaveBeenCalledWith({
      where: { spaceId_key: { spaceId: 1, key: 'reminders.promiseSoonDays' } },
      create: { spaceId: 1, key: 'reminders.promiseSoonDays', value: '3' },
      update: { value: '3' },
    });
    expect(await controller.reminders()).toEqual({ staleHours: 48, promiseSoonDays: 3 });
  });

  it('stores 0, which turns a reminder off', async () => {
    const { db, controller } = setup();

    await controller.saveReminders({ staleHours: 0, promiseSoonDays: 0 });

    expect(db.setting.upsert).toHaveBeenCalledTimes(2);
    expect(await controller.reminders()).toEqual({ staleHours: 0, promiseSoonDays: 0 });
  });

  // The values are kept in memory after the first read: by space, or a space would get the
  // reminders another one saved, or read before it.
  it('keeps the reminders of each space apart, also in memory', async () => {
    const rows = new Map<string, string>([['2/reminders.staleHours', '12']]);
    const where = ({ spaceId_key: { spaceId, key } }: { spaceId_key: { spaceId: number; key: string } }): string => `${spaceId}/${key}`;
    const db = {
      setting: {
        findUnique: jest.fn(({ where: unique }: { where: Parameters<typeof where>[0] }) => {
          const value = rows.get(where(unique));
          return Promise.resolve(value === undefined ? null : { value });
        }),
        upsert: jest.fn(({ where: unique, update }: { where: Parameters<typeof where>[0]; update: { value: string } }) => {
          rows.set(where(unique), update.value);
          return Promise.resolve({});
        }),
      },
    };
    const controller = new SettingsController(new SettingsService(db as unknown as PrismaService));

    expect(await controller.reminders()).toEqual({ staleHours: 48, promiseSoonDays: 0 });
    await controller.saveReminders({ promiseSoonDays: 5 });

    setCurrentSpaceId(2);
    expect(await controller.reminders()).toEqual({ staleHours: 12, promiseSoonDays: 0 });

    setCurrentSpaceId(1);
    expect(await controller.reminders()).toEqual({ staleHours: 48, promiseSoonDays: 5 });
    expect([...rows.keys()].sort()).toEqual(['1/reminders.promiseSoonDays', '2/reminders.staleHours']);
  });
});
