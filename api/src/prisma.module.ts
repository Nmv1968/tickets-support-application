import { Global, Module } from '@nestjs/common';
import { PrismaService } from './prisma.service';
import { SpaceContext, spaceContext } from './spaces/space-context';
import { ScopedPrisma, TenantPrisma, createScopedPrisma, createTenantPrisma } from './spaces/tenant-prisma';

/**
 * The clients of the database, for every module without importing this one (docs/multi-tenant.md
 * 3.2): the root client (`PrismaService`), the context of the spaces (`SpaceContext`), and the two
 * clients over the root one that share its pool, `ScopedPrisma` and `TenantPrisma`. The services
 * inject `TenantPrisma`; the root client is left to the few files that need it (health, the guard of
 * the clients says which). `ScopedPrisma` is not exported: only the factory of `TenantPrisma` uses
 * it, for `tenantTransaction`. It is the only provider of `PrismaService`: one more would open a pool
 * of connections of its own.
 */
@Global()
@Module({
  providers: [
    PrismaService,
    { provide: SpaceContext, useValue: spaceContext },
    { provide: ScopedPrisma, useFactory: (root: PrismaService) => createScopedPrisma(root), inject: [PrismaService] },
    {
      provide: TenantPrisma,
      useFactory: (root: PrismaService, scoped: ScopedPrisma) => createTenantPrisma(root, scoped),
      inject: [PrismaService, ScopedPrisma],
    },
  ],
  exports: [PrismaService, SpaceContext, TenantPrisma],
})
export class PrismaModule {}
