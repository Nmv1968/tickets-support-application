import { Module } from '@nestjs/common';
import { EventsModule } from '../events/events.module';
import { SpacesModule } from '../spaces/spaces.module';
import { AdminSpacesController } from './admin-spaces.controller';
import { AdminSpacesService } from './admin-spaces.service';

/** The console of the superadmin (docs/multi-tenant.md, phases 2 and 3): the spaces of the installation and who is in each. */
@Module({ imports: [EventsModule, SpacesModule], controllers: [AdminSpacesController], providers: [AdminSpacesService] })
export class AdminModule {}
