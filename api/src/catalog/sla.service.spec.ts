import type { Priority } from '@prisma/client';
import { fakeAudit, fakeTenantPrisma, inRequests } from '../common/testing';
import { SlaService } from './sla.service';

// What the hours of the SLA leave in the audit. What is stored, through the controller, is in
// catalog.controller.spec.ts.
describe('SlaService, in the audit', () => {
  /** The service, in requests of space 1, which has hours for "Alta" and for "Baja". */
  const setup = () => {
    const rows = new Map<Priority, number>([
      ['HIGH', 8],
      ['LOW', 72],
    ]);
    const slaPolicy = {
      findMany: jest.fn(() => Promise.resolve([...rows].map(([priority, hours]) => ({ spaceId: 1, priority, hours })))),
      upsert: jest.fn(({ create }: { create: { priority: Priority; hours: number } }) => {
        rows.set(create.priority, create.hours);
        return Promise.resolve(create);
      }),
    };
    const audit = fakeAudit();
    return { slaPolicy, audit, sla: inRequests(new SlaService(fakeTenantPrisma({ slaPolicy }).client, audit.service), () => 1) };
  };

  it('leaves one row for a save, with the priorities whose hours changed', async () => {
    const { slaPolicy, audit, sla } = setup();

    // As the settings screen saves them: all four, also the ones nobody touched.
    await sla.save([
      { priority: 'LOW', hours: 72 },
      { priority: 'MEDIUM', hours: 0 },
      { priority: 'HIGH', hours: 6 },
      { priority: 'CRITICAL', hours: 2 },
    ]);

    expect(audit.events).toEqual([
      { action: 'config.sla.updated', details: { before: { HIGH: 8, CRITICAL: 0 }, after: { HIGH: 6, CRITICAL: 2 } }, spaceId: 1 },
    ]);
    // The hours before, of the space of the request.
    expect(slaPolicy.findMany).toHaveBeenCalledWith({ where: { spaceId: 1 } });
  });

  it('leaves none for a save that changes nothing', async () => {
    const { audit, sla } = setup();

    await sla.save([
      { priority: 'HIGH', hours: 8 },
      { priority: 'CRITICAL', hours: 0 },
    ]);

    expect(audit.events).toEqual([]);
  });

  it('leaves none when the save fails, and the save fails when its row cannot be written', async () => {
    const { slaPolicy, audit, sla } = setup();

    slaPolicy.upsert.mockResolvedValueOnce({ priority: 'HIGH', hours: 6 }).mockRejectedValueOnce(new Error('sin conexión'));
    await expect(sla.save([{ priority: 'HIGH', hours: 6 }, { priority: 'LOW', hours: 48 }])).rejects.toThrow('sin conexión');
    expect(audit.events).toEqual([]);

    audit.record.mockRejectedValueOnce(new Error('sin auditoría'));
    await expect(sla.save([{ priority: 'HIGH', hours: 6 }])).rejects.toThrow('sin auditoría');
  });
});
