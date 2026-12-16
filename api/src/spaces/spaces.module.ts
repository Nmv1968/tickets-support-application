import { Module } from '@nestjs/common';
import { SpaceProvisioner } from './space-provisioner';

/**
 * What a space is given to be worked in (`SpaceProvisioner`), for the seed and for the console. The
 * context of the spaces (space-context.ts) and the clients of the database (tenant-prisma.ts) come
 * from the global `PrismaModule`; the rest of this folder is plain functions over a client
 * (`spaceAccess`, `readDefaultSpaceId`, `allocateTicketNumbers`), with no provider.
 */
@Module({ providers: [SpaceProvisioner], exports: [SpaceProvisioner] })
export class SpacesModule {}
