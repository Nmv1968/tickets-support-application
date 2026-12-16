import { Body, Controller, Get, Put } from '@nestjs/common';
import { IsInt, Max, Min } from 'class-validator';
import { CurrentUser, SpaceAdmin, Superadmin } from '../common/auth';
import type { AuthUser } from '../common/auth';
import { MAX_ID } from '../common/id.pipe';
import { AlertReader } from './alert-reader';
import type { AlertsAnswer } from './alert-reader';

const NO_ALERT = { message: 'La alerta no existe' };

/** `PUT /alerts/read` and `PUT /admin/alerts/read`. */
export class ReadAlertsDto {
  /** The newest alert they have seen: that one and all before it are read. */
  @IsInt() @Min(1, NO_ALERT) @Max(MAX_ID, NO_ALERT) id!: number;
}

/** The alerts of the space, for its administrators (docs/multi-tenant.md 10.9). */
@SpaceAdmin()
@Controller('alerts')
export class AlertsController {
  constructor(private readonly alerts: AlertReader) {}

  @Get()
  list(@CurrentUser() user: AuthUser): Promise<AlertsAnswer> {
    return this.alerts.ofSpace(user);
  }

  @Put('read')
  read(@Body() { id }: ReadAlertsDto, @CurrentUser() user: AuthUser): Promise<AlertsAnswer> {
    return this.alerts.markInSpace(user, id);
  }
}

/** The alerts of the installation and of its spaces, for the superadmins. */
@Superadmin()
@Controller('admin/alerts')
export class AdminAlertsController {
  constructor(private readonly alerts: AlertReader) {}

  @Get()
  list(@CurrentUser() user: AuthUser): Promise<AlertsAnswer> {
    return this.alerts.ofConsole(user);
  }

  @Put('read')
  read(@Body() { id }: ReadAlertsDto, @CurrentUser() user: AuthUser): Promise<AlertsAnswer> {
    return this.alerts.markInConsole(user, id);
  }
}
