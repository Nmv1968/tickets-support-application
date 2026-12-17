import { Module } from '@nestjs/common';
import { SpaceExporter } from './space-exporter';
import { SpaceExports } from './space-exports';

/** The packages of the spaces (docs/multi-tenant.md 6.2), for the console that asks for them. The command line (cli.ts) has the exporter alone. */
@Module({ providers: [SpaceExporter, SpaceExports], exports: [SpaceExports] })
export class ExportModule {}
