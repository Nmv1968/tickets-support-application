import { Global, Module } from '@nestjs/common';
import { AuditService } from './audit.service';

/**
 * The audit, for every module without importing this one: most of them write in it. Global too for its
 * turn to stop (`AuditService.onApplicationShutdown`): after every other module, and before
 * PrismaModule, which AppModule imports first. Reading it comes with phase 5.
 */
@Global()
@Module({ providers: [AuditService], exports: [AuditService] })
export class AuditModule {}
