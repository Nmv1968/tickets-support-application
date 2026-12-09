import { Module } from '@nestjs/common';
import { DefaultSpaceLoader } from './current-space';

/**
 * What the API needs to know of the spaces as it starts: the default space, for `currentSpaceId()`.
 * The rest of this folder is plain functions over a client (`readDefaultSpaceId`,
 * `allocateTicketNumbers`), with no provider. `PrismaService` comes from the global `PrismaModule`.
 */
@Module({ providers: [DefaultSpaceLoader] })
export class SpacesModule {}
