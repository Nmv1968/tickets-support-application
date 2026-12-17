import { Injectable, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { SpacePurge } from './admin/space-purge.service';
import { AlertsModule } from './alerts/alerts.module';
import { AuditModule } from './audit/audit.module';
import { jwtOptions } from './common/session-token';
import { EventsModule } from './events/events.module';
import { PrismaModule } from './prisma.module';
import { SpaceExporter } from './spaces/export/space-exporter';
import { ImportPlanner } from './spaces/import/import-plan';
import { PgRestore } from './spaces/import/pg-restore';
import { SourceOpener } from './spaces/import/source-opener';
import { SpaceImporter } from './spaces/import/space-importer';
import { SpacesModule } from './spaces/spaces.module';

/** The purge, for the import that does not end. The ones of the deleted spaces are of the API, which may be running: here they do not go on. */
@Injectable()
class OwnPurge extends SpacePurge {
  override onApplicationBootstrap(): void {
    return undefined;
  }
}

/**
 * What the commands of cli.ts need of the API: the export and the import of a space, with the same audit and the
 * same alerts. Nothing that the start of the API does: neither its seed, nor the jobs of the console, whose
 * folders are of the process of the API.
 */
@Module({
  imports: [
    // The same files as AppModule, for a run out of the container.
    ConfigModule.forRoot({ isGlobal: true, envFilePath: ['.env', '../.env'] }),
    JwtModule.registerAsync({ global: true, useFactory: () => jwtOptions(process.env) }),
    PrismaModule,
    AuditModule,
    AlertsModule,
    EventsModule,
    SpacesModule,
  ],
  providers: [SpaceExporter, PgRestore, SourceOpener, ImportPlanner, SpaceImporter, { provide: SpacePurge, useClass: OwnPurge }],
})
export class CliModule {}
