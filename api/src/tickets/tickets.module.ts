import { Module } from '@nestjs/common';
import { EventsModule } from '../events/events.module';
import { SettingsModule } from '../settings/settings.module';
import { AttachmentsController } from './attachments.controller';
import { AttachmentsService } from './attachments.service';
import { TicketsController } from './tickets.controller';
import { TicketsService } from './tickets.service';

/**
 * The cases, with their observations, attachments and timer. The AI works on a case through `TicketsService`.
 * With the live events: the notice of a case given to somebody goes to their streams (src/notices/).
 */
@Module({
  imports: [SettingsModule, EventsModule],
  controllers: [TicketsController, AttachmentsController],
  providers: [TicketsService, AttachmentsService],
  exports: [TicketsService],
})
export class TicketsModule {}
