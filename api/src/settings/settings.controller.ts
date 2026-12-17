import { Body, Controller, Get, HttpCode, HttpStatus, Put } from '@nestjs/common';
import { IsInt, IsOptional, Max, Min } from 'class-validator';
import { Member, Permission } from '../common/auth';
import { REMINDER_MAX, SettingsService } from './settings.service';
import type { Reminders } from './settings.service';

/** Each field is optional: a screen saves only the reminder it edits. A null counts as not sent. */
class RemindersDto {
  /** Forgotten cases. 0 turns the reminder off. Upper limit: one year. */
  @IsOptional() @IsInt() @Min(0) @Max(REMINDER_MAX.staleHours) staleHours?: number;
  /** Advance notice before a promised delivery date, in days. 0 = no advance notice. */
  @IsOptional() @IsInt() @Min(0) @Max(REMINDER_MAX.promiseSoonDays) promiseSoonDays?: number;
}

@Controller('settings')
export class SettingsController {
  constructor(private readonly settings: SettingsService) {}

  @Member()
  @Get('reminders')
  async reminders(): Promise<Reminders> {
    const [staleHours, promiseSoonDays] = await Promise.all([this.settings.staleHours(), this.settings.promiseSoonDays()]);
    return { staleHours, promiseSoonDays };
  }

  @Permission('config.sla')
  @Put('reminders')
  @HttpCode(HttpStatus.NO_CONTENT)
  saveReminders(@Body() dto: RemindersDto): Promise<void> {
    return this.settings.saveReminders(dto);
  }
}
