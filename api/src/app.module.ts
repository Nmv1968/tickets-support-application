import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { AiModule } from './ai/ai.module';
import { AuditModule } from './audit/audit.module';
import { AuthModule } from './auth/auth.module';
import { BrandingModule } from './branding/branding.module';
import { CatalogsModule } from './catalogs.module';
import { JwtGuard, PermissionsGuard } from './common/auth';
import { PrismaExceptionFilter } from './common/prisma-exception.filter';
import { RouteErrorsFilter } from './common/route-errors.filter';
import { jwtOptions } from './common/session-token';
import { throttlerOptions } from './common/throttle';
import { DashboardModule } from './dashboard/dashboard.module';
import { ChangeEventsInterceptor } from './events/change-events.interceptor';
import { EventsModule } from './events/events.module';
import { HealthModule } from './health/health.module';
import { PreferencesModule } from './preferences/preferences.module';
import { PrismaModule } from './prisma.module';
import { SeedService } from './seed.service';
import { SettingsModule } from './settings/settings.module';
import { SpaceProvisioner } from './spaces/space-provisioner';
import { SpacesModule } from './spaces/spaces.module';
import { TicketsModule } from './tickets/tickets.module';
import { TransferModule } from './transfer/transfer.module';
import { UsersModule } from './users/users.module';

/**
 * The API: one module per part of it, and here what goes for every request (the guards, the
 * interceptor of the live events, the filters of the errors of the database and of the routes)
 * and the seed, with what it gives each space.
 */
@Module({
  imports: [
    // api/.env holds development values; ../.env is the file Docker Compose also reads.
    ConfigModule.forRoot({ isGlobal: true, envFilePath: ['.env', '../.env'] }),
    // A factory, like the one below: the secret and the lifetime of the tokens come from the .env files.
    JwtModule.registerAsync({ global: true, useFactory: () => jwtOptions(process.env) }),
    // A factory, so that the limits are read once ConfigModule has loaded the .env files. With the
    // JwtService of the login check: a request with a valid token counts for its user.
    ThrottlerModule.forRootAsync({ inject: [JwtService], useFactory: (jwt: JwtService) => throttlerOptions(process.env, jwt) }),
    PrismaModule,
    // After the database, which closes after it: the audit waits a moment for its last rows as the API stops.
    AuditModule,
    // Right after the database: it reads the default space as the API starts (defaultSpaceId), the one
    // of the public logo and of a superadmin who is a member of no space.
    SpacesModule,
    AuthModule,
    UsersModule,
    CatalogsModule,
    TicketsModule,
    AiModule,
    DashboardModule,
    TransferModule,
    SettingsModule,
    PreferencesModule,
    BrandingModule,
    EventsModule,
    HealthModule,
  ],
  providers: [
    SeedService,
    SpaceProvisioner,
    // Before the login check: a flood of requests is cut before each one reaches the database. It
    // checks the signature of the token itself to tell whose budget a request spends.
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    { provide: APP_GUARD, useClass: JwtGuard },
    // After the login check, whose user it reads: a route answers 403 to who lacks the permission it asks for.
    { provide: APP_GUARD, useClass: PermissionsGuard },
    { provide: APP_INTERCEPTOR, useClass: ChangeEventsInterceptor },
    { provide: APP_FILTER, useClass: PrismaExceptionFilter },
    // Also for the requests no route takes: Nest answers those through the global filters too.
    { provide: APP_FILTER, useClass: RouteErrorsFilter },
  ],
})
export class AppModule {}
