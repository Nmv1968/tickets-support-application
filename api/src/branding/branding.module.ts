import { Module } from '@nestjs/common';
import { EventsModule } from '../events/events.module';
import { BrandingController } from './branding.controller';
import { BrandingService } from './branding.service';

/** The logo of the company. */
@Module({ imports: [EventsModule], controllers: [BrandingController], providers: [BrandingService] })
export class BrandingModule {}
