import { Module } from '@nestjs/common';
import { EventsModule } from '../events/events.module';
import { SettingsModule } from '../settings/settings.module';
import { NoticesController } from './notices.controller';
import { NoticesService } from './notices.service';

/**
 * The notices of the bell for each person: a case somebody else gave them. `TicketsService` writes them, in
 * the transaction that assigns the case (`writeAssignmentNotices`), and `AssigneesService` takes the unread
 * ones of the user a responsible stops being (`dropUnlinkedNotices`); this reads them and marks them read, and
 * tells the streams of who read some (`EventsService`).
 */
@Module({ imports: [SettingsModule, EventsModule], controllers: [NoticesController], providers: [NoticesService] })
export class NoticesModule {}
