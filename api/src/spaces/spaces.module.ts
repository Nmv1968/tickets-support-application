import { Module } from '@nestjs/common';
import { DefaultSpaceLoader } from './current-space';

/**
 * What the API needs to know of the spaces as it starts: the default space, the one `JwtGuard` gives
 * every request (`defaultSpaceId()`). The context of the spaces (space-context.ts) and the clients
 * of the database (tenant-prisma.ts) come from the global `PrismaModule`; the rest of this folder is
 * plain functions over a client (`readDefaultSpaceId`, `allocateTicketNumbers`), with no provider.
 */
@Module({ providers: [DefaultSpaceLoader] })
export class SpacesModule {}
