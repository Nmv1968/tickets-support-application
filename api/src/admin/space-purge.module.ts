import { Module } from '@nestjs/common';
import { EventsModule } from '../events/events.module';
import { SpacePurge } from './space-purge.service';

/** The purge of the deleted spaces, for the console that deletes them and for the import that leaves one halfway. One of it for the whole API: it purges one space at a time. */
@Module({ imports: [EventsModule], providers: [SpacePurge], exports: [SpacePurge] })
export class SpacePurgeModule {}
