import { Global, Module } from '@nestjs/common';
import { AdminAuditController, AuditController } from './audit.controller';
import { AuditReader } from './audit-reader';
import { AuditService } from './audit.service';

/**
 * The audit, for every module without importing this one: most of them write in it. Global too for its
 * turn to stop (`AuditService.onApplicationShutdown`): after every other module, and before
 * PrismaModule, which AppModule imports first. And its viewer (docs/multi-tenant.md, phase 5), which only reads.
 */
@Global()
@Module({ controllers: [AuditController, AdminAuditController], providers: [AuditService, AuditReader], exports: [AuditService] })
export class AuditModule {}
