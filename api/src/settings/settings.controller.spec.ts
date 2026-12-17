import { fakeAudit, fakeTenantPrisma, inSpace } from '../common/testing';
import { EventsService } from '../events/events.service';
import { SettingsController } from './settings.controller';
import { SettingsService, canBeSetting } from './settings.service';

describe('reminder settings', () => {
  type Reminders = Parameters<SettingsController['saveReminders']>[0];

  /** The controller and the real service over a fake database without stored settings. */
  const setup = () => {
    const db = fakeTenantPrisma({ setting: { findUnique: jest.fn().mockResolvedValue(null), upsert: jest.fn().mockResolvedValue({}) } });
    const audit = fakeAudit();
    return { db, audit, controller: new SettingsController(new SettingsService(db.client, audit.service, new EventsService())) };
  };

  it('knows the values it could have saved, for an import', () => {
    const keys = ['reminders.staleHours', 'reminders.promiseSoonDays'];
    expect(['0', '60'].map((value) => keys.map((key) => canBeSetting(key, value)))).toEqual([[true, true], [true, true]]);
    expect(['61', '8760'].map((value) => keys.map((key) => canBeSetting(key, value)))).toEqual([[true, false], [true, false]]);
    for (const value of ['8761', '1e300', '-1', '1.5', '', ' 5', 'nada', 'Infinity', '9'.repeat(400)]) expect(keys.map((key) => [value, canBeSetting(key, value)])).toEqual(keys.map(() => [value, false]));
    expect(canBeSetting('otro', '1e300')).toBe(true);
  });

  // The checks of the request body let a null through. Stored, it turned the reminder off until the API restarted.
  it('reads a null as "not sent": nothing is stored and the reminders stay as they were', () =>
    inSpace(1, async () => {
      const { db, controller } = setup();

      await controller.saveReminders({ staleHours: null, promiseSoonDays: null } as unknown as Reminders);

      expect(db.setting.upsert).not.toHaveBeenCalled();
      expect(await controller.reminders()).toEqual({ staleHours: 48, promiseSoonDays: 0 });
    }));

  it('stores only the reminder that is sent, in the space of the request', () =>
    inSpace(1, async () => {
      const { db, controller } = setup();

      await controller.saveReminders({ promiseSoonDays: 3 });

      expect(db.setting.upsert).toHaveBeenCalledTimes(1);
      expect(db.setting.upsert).toHaveBeenCalledWith({
        where: { spaceId_key: { spaceId: 1, key: 'reminders.promiseSoonDays' } },
        create: { spaceId: 1, key: 'reminders.promiseSoonDays', value: '3' },
        update: { value: '3' },
      });
      expect(await controller.reminders()).toEqual({ staleHours: 48, promiseSoonDays: 3 });
    }));

  it('stores 0, which turns a reminder off', () =>
    inSpace(1, async () => {
      const { db, controller } = setup();

      await controller.saveReminders({ staleHours: 0, promiseSoonDays: 0 });

      expect(db.setting.upsert).toHaveBeenCalledTimes(2);
      expect(await controller.reminders()).toEqual({ staleHours: 0, promiseSoonDays: 0 });
    }));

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
    const controller = new SettingsController(new SettingsService(fakeTenantPrisma(db).client, fakeAudit().service, new EventsService()));

    await inSpace(1, async () => {
      expect(await controller.reminders()).toEqual({ staleHours: 48, promiseSoonDays: 0 });
      await controller.saveReminders({ promiseSoonDays: 5 });
    });

    expect(await inSpace(2, () => controller.reminders())).toEqual({ staleHours: 12, promiseSoonDays: 0 });

    expect(await inSpace(1, () => controller.reminders())).toEqual({ staleHours: 48, promiseSoonDays: 5 });
    expect([...rows.keys()].sort()).toEqual(['1/reminders.promiseSoonDays', '2/reminders.staleHours']);
  });

  it('keeps nothing in memory of a space that was deleted', async () => {
    const events = new EventsService();
    const { db, audit } = setup();
    const service = new SettingsService(db.client, audit.service, events);
    const read = async (): Promise<number> => {
      db.setting.findUnique.mockClear();
      for (const spaceId of [1, 2]) await inSpace(spaceId, () => service.staleHours());
      return db.setting.findUnique.mock.calls.length;
    };
    expect([await read(), await read()]).toEqual([2, 0]);

    events.spaceClosed(2);

    expect([await read(), await read()]).toEqual([1, 0]);
  });

  // Saved apart, a failure between the two left one reminder of the form changed and the other not.
  it('stores both in one transaction, and keeps what there was when a write fails, also in memory', () =>
    inSpace(1, async () => {
      const { db, audit, controller } = setup();
      db.setting.upsert.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('sin conexión'));

      await expect(controller.saveReminders({ staleHours: 12, promiseSoonDays: 3 })).rejects.toThrow('sin conexión');

      expect(db.tenantTransaction).toHaveBeenCalledTimes(1);
      expect(audit.events).toEqual([]);
      expect(await controller.reminders()).toEqual({ staleHours: 48, promiseSoonDays: 0 });
    }));

  describe('in the audit', () => {
    it('leaves one row for a save, with the reminders that changed', () =>
      inSpace(1, async () => {
        const { audit, controller } = setup();

        await controller.saveReminders({ staleHours: 12, promiseSoonDays: 3 });
        // The form sends both. Nothing is stored in this fake, so 0 is what the notice already is.
        await controller.saveReminders({ staleHours: 24, promiseSoonDays: 0 });

        expect(audit.events).toEqual([
          { action: 'config.reminders.updated', details: { before: { staleHours: 48, promiseSoonDays: 0 }, after: { staleHours: 12, promiseSoonDays: 3 } }, spaceId: 1 },
          { action: 'config.reminders.updated', details: { before: { staleHours: 48 }, after: { staleHours: 24 } }, spaceId: 1 },
        ]);
      }));

    it('leaves none for a save that changes nothing', () =>
      inSpace(1, async () => {
        const { audit, controller } = setup();

        await controller.saveReminders({ staleHours: 48, promiseSoonDays: 0 });
        await controller.saveReminders({});

        expect(audit.events).toEqual([]);
      }));

    // A change nobody could answer for does not go in.
    it('fails with its row: the reminders stay as they were', () =>
      inSpace(1, async () => {
        const { audit, controller } = setup();
        audit.record.mockRejectedValueOnce(new Error('sin auditoría'));

        await expect(controller.saveReminders({ staleHours: 12 })).rejects.toThrow('sin auditoría');

        expect(await controller.reminders()).toEqual({ staleHours: 48, promiseSoonDays: 0 });
      }));
  });
});
