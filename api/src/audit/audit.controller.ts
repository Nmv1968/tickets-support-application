import { Controller, Get, Query } from '@nestjs/common';
import { SpaceAdmin, Superadmin } from '../common/auth';
import { AuditReader, parseAuditQuery } from './audit-reader';
import type { AdminAuditPage, AuditActorDto, AuditPage } from './audit-reader';

// There is nothing to write here: no route changes or deletes a row, for nobody.

/** The audit of the space, for its administrators (the system role: no permission gives it, docs/multi-tenant.md section 9). */
@SpaceAdmin()
@Controller('audit')
export class AuditController {
  constructor(private readonly audit: AuditReader) {}

  @Get()
  page(@Query() query: Record<string, unknown>): Promise<AuditPage> {
    return this.audit.page(parseAuditQuery(query));
  }

  @Get('actors')
  actors(): Promise<AuditActorDto[]> {
    return this.audit.actors();
  }
}

/** The audit of every space and of the installation, for the superadmins. */
@Superadmin()
@Controller('admin/audit')
export class AdminAuditController {
  constructor(private readonly audit: AuditReader) {}

  @Get()
  page(@Query() query: Record<string, unknown>): Promise<AdminAuditPage> {
    return this.audit.consolePage(parseAuditQuery(query));
  }

  @Get('actors')
  actors(): Promise<AuditActorDto[]> {
    return this.audit.consoleActors();
  }
}
