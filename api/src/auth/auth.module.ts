import { Module } from '@nestjs/common';
import { EventsModule } from '../events/events.module';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';

/**
 * The login, the space a session works in, and the change of the own password, which ends the sessions
 * of the user and tells the live streams so through `EventsService`. The checks every request goes through (JwtGuard,
 * PermissionsGuard) are global: see AppModule. The users themselves are in UsersModule.
 */
@Module({ imports: [EventsModule], controllers: [AuthController], providers: [AuthService] })
export class AuthModule {}
