import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AuthUser } from '../common/auth';
import { TEST_SPACE, askerOf, day, fakeAudit, fakeTenantPrisma, inSpace, openQueue } from '../common/testing';
import type { FakeAudit, FakeCase } from '../common/testing';
import type { SettingsService } from '../settings/settings.service';
import { spaceContext } from '../spaces/space-context';
import type { TenantPrisma } from '../spaces/tenant-prisma';
import type { TicketFilters } from '../tickets/ticket-filters';
import type { ImportOptions, ImportResult } from './sheet-import';
import type { SheetFile } from './sheet-reading';
import { TransferService } from './transfer.service';

// What the tests of the transfers share. Only tests load this file: the build leaves it out
// (tsconfig.build.json).

/** What every list and export asks for unless the filter says otherwise: the cases that are not archived. */
export const active = { archivedAt: null };

/** What the controller calls of TransferService, with the bytes of a sheet, and who asks only where the test is about them. */
export interface TransferCalls {
  import: (file: SheetFile, options: ImportOptions, user: AuthUser) => Promise<ImportResult>;
  template: () => Promise<Buffer>;
  xlsx: (filters: TicketFilters) => Promise<Buffer>;
  pdf: (filters: TicketFilters) => Promise<Buffer>;
}

/** `file` on disk, as multer leaves the sheet of an import: what `TransferService.import` takes, and takes away. */
export async function uploaded({ buffer, originalname }: SheetFile): Promise<{ path: string; originalname: string }> {
  const path = join(tmpdir(), `soporte-hoja-${randomUUID()}`);
  await writeFile(path, buffer);
  return { path, originalname };
}

/**
 * A TransferService over a fake database: an object with only the Prisma calls the test expects,
 * made a fake TenantPrisma (`fakeTenantPrisma`) unless it already is one, as a test that keeps its
 * own transactions gives it. Each call runs as a request of the space `spaceId` runs, inside its
 * context (`inSpace`). The filters go through the real `spaceWhere`, with both reminders off. A test
 * of what a transfer leaves in the audit gives its own `audit`.
 */
export function serviceOn(db: object, spaceId: number = TEST_SPACE, audit: FakeAudit = fakeAudit()): TransferCalls {
  const settings: Pick<SettingsService, 'reminderRules'> = {
    reminderRules: () => Promise.resolve({ staleBefore: null, promiseSoonDays: 0 }),
  };
  const client = 'tenantTransaction' in db ? (db as TenantPrisma) : fakeTenantPrisma(db).client;
  const service = new TransferService(client, settings as SettingsService, audit.service, openQueue());
  return {
    import: async (file, options, user) => {
      const sheet = await uploaded(file);
      return inSpace(spaceId, () => service.import(sheet, options, askerOf(user)));
    },
    template: () => inSpace(spaceId, () => service.template()),
    xlsx: (filters) => inSpace(spaceId, () => service.xlsx(filters, askerOf())),
    pdf: (filters) => inSpace(spaceId, () => service.pdf(filters, askerOf())),
  };
}

/**
 * Records, call by call, whether `mock` ran inside a `tenantTransaction`: whether the context of
 * the call had its `tx`. It answers as it did. For a mock of a fake table, before the test runs.
 */
export function inTransactionCalls(mock: jest.Mock): boolean[] {
  const calls: boolean[] = [];
  const answer = mock.getMockImplementation();
  mock.mockImplementation((...args: unknown[]): unknown => {
    calls.push(spaceContext.getStore()?.tx !== undefined);
    return answer?.(...args);
  });
  return calls;
}

/** A case as an export reads it, for `caseTables`. */
export const exportRow = (changes: Partial<FakeCase> = {}): FakeCase => ({
  id: 7,
  date: day('2026-11-02'),
  company: { name: 'ACME' },
  description: 'No abre la factura',
  status: 'PENDING',
  assignees: [{ assignee: { name: 'Ana' } }],
  priority: 'HIGH',
  module: { name: 'Facturas' },
  supportTypes: [],
  estimatedMinutes: 30,
  spentMinutes: 0,
  promisedDate: null,
  dueAt: null,
  resolvedAt: null,
  archivedAt: null,
  createdAt: new Date(2026, 10, 2, 9, 0),
  notes: [],
  ...changes,
});
