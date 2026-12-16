import { Module } from '@nestjs/common';
import { EventsModule } from '../events/events.module';
import { PreferencesModule } from '../preferences/preferences.module';
import { AlertReader } from './alert-reader';
import { AlertService } from './alert.service';
import { AlertWebhook } from './alert-webhook';
import { AdminAlertsController, AlertsController } from './alerts.controller';

/**
 * The alerts (docs/multi-tenant.md 10.9): what the administrators of a space and the superadmins should
 * look at. Nobody calls it: `AlertService` watches what goes to the audit.
 */
@Module({
  imports: [EventsModule, PreferencesModule],
  controllers: [AlertsController, AdminAlertsController],
  providers: [AlertService, AlertWebhook, AlertReader],
})
export class AlertsModule {}
