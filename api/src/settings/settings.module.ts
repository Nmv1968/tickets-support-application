import { Module } from '@nestjs/common';
import { EventsModule } from '../events/events.module';
import { SettingsController } from './settings.controller';
import { SettingsService } from './settings.service';

/** What is set for the whole team. The cases and their exports read its reminder rules through `SettingsService`. */
@Module({ imports: [EventsModule], controllers: [SettingsController], providers: [SettingsService], exports: [SettingsService] })
export class SettingsModule {}
