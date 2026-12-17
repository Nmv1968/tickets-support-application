import { Injectable } from '@nestjs/common';
import { Priority } from '@prisma/client';
import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsEnum, IsInt, Max, Min, ValidateNested } from 'class-validator';
import { AuditService } from '../audit/audit.service';
import { changedFields } from '../common/changed-fields';
import { PRIORITIES } from '../common/labels';
import { currentSpaceId } from '../spaces/current-space';
import { lockEdit } from '../spaces/edit-lock';
import { TenantPrisma } from '../spaces/tenant-prisma';

/** The most hours of a priority: a year. The least is one. */
export const SLA_HOURS_MAX = 24 * 365;

export class SlaItem {
  @IsEnum(Priority) priority!: Priority;
  @IsInt() @Min(1) @Max(SLA_HOURS_MAX) hours!: number;
}

export class SlaInput {
  @IsArray() @ArrayMaxSize(4) @ValidateNested({ each: true }) @Type(() => SlaItem) items!: SlaItem[];
}

/** The hours each priority gives a case to be resolved in: its deadline. Each space has its own. */
@Injectable()
export class SlaService {
  constructor(
    private readonly prisma: TenantPrisma,
    private readonly audit: AuditService,
  ) {}

  /** Every priority, with 0 hours for one the SLA gives none. */
  async hours(): Promise<{ priority: Priority; hours: number }[]> {
    const rows = await this.prisma.slaPolicy.findMany({ where: { spaceId: currentSpaceId() } });
    return PRIORITIES.map((priority) => ({ priority, hours: rows.find((r) => r.priority === priority)?.hours ?? 0 }));
  }

  /** New hours apply to tickets created or re-prioritised from now on. All of them, or none if one fails. */
  async save(items: SlaItem[]): Promise<void> {
    const spaceId = currentSpaceId();
    await this.prisma.tenantTransaction(async (tx) => {
      await lockEdit(tx, 'sla', spaceId);
      const rows = await tx.slaPolicy.findMany({ where: { spaceId } });
      const before: Partial<Record<Priority, number>> = {};
      const after: Partial<Record<Priority, number>> = {};
      for (const item of items) {
        // 0 for a priority that had no hours, as `hours` says it.
        before[item.priority] = rows.find((row) => row.priority === item.priority)?.hours ?? 0;
        after[item.priority] = item.hours;
        await tx.slaPolicy.upsert({
          where: { spaceId_priority: { spaceId, priority: item.priority } },
          create: { spaceId, priority: item.priority, hours: item.hours },
          update: { hours: item.hours },
        });
      }
      const changed = changedFields(before, after);
      if (changed) await this.audit.record(tx, { action: 'config.sla.updated', details: changed });
    });
  }
}
