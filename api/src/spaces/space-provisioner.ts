import { Injectable } from '@nestjs/common';
import { Priority, SystemRole } from '@prisma/client';
import { searchKey } from '../common/labels';
import { OPEN_SPACE } from './access';
import { withSpace } from './space-context';
import { TenantPrisma } from './tenant-prisma';

/** Starting point only. The team edits the catalog from Configuración > Módulos. */
export const INITIAL_MODULES = [
  'Ventas',
  'Compras',
  'Inventario',
  'Órdenes de trabajo',
  'Servicios',
  'Clientes y proveedores',
  'Contabilidad y finanzas',
  'Caja y bancos',
  'Impuestos',
  'Facturación electrónica',
  'Recursos humanos / Nómina',
  'Manufactura',
  'Proyectos',
  'Reportes',
  'Cargas masivas (Excel)',
  'Impresión de documentos',
  'Configuración y permisos',
  'Acceso y sesión',
  'Otros',
];

/** The hours of the SLA a space starts with, per priority. The team edits them from Configuración > SLA. */
export const INITIAL_SLA: Record<Priority, number> = { CRITICAL: 4, HIGH: 8, MEDIUM: 24, LOW: 72 };

/**
 * The names of the system roles, the same in every space: 20261215120000_roles_memberships gave them
 * to the spaces there were. What each one lets do is in the code (`SYSTEM_PERMISSIONS`), and its row
 * holds no permissions.
 */
export const SYSTEM_ROLE_NAMES: Readonly<Record<SystemRole, string>> = { ADMIN: 'Administrador', AGENT: 'Agente' };

export interface ProvisionOptions {
  /**
   * Also the initial modules (`INITIAL_MODULES`), when the space has none. Only the default space of
   * a new installation gets them, as the one team of v1 did on its first start; a space made from
   * the console starts without any (docs/multi-tenant.md, Q1 and Q10).
   */
  modules?: boolean;
}

/**
 * What a space needs to be worked in, and is not data of a team: its system roles, the hours of the
 * SLA of each priority and, for the first space, the initial modules. Gives a space only what it lacks,
 * never changes what it has, and can run again (docs/multi-tenant.md 6.1).
 */
@Injectable()
export class SpaceProvisioner {
  constructor(private readonly prisma: TenantPrisma) {}

  /**
   * Gives the space `spaceId` the system roles it has not, the hours of each priority it has none for
   * and, with `modules`, the initial modules when it has no module. Writes in that space
   * (`withSpace`), whatever the context of the caller: the start of the API has none. Not inside
   * `tenantTransaction`.
   */
  async provision(spaceId: number, options: ProvisionOptions = {}): Promise<void> {
    await withSpace(spaceId, () => this.fill(spaceId, options));
  }

  /** The same, for work that is already in the space `spaceId`: in its transaction, when it has one. */
  async fill(spaceId: number, options: ProvisionOptions = {}): Promise<void> {
    // First the roles: nobody can be in a space without one. Each role it already has stays as it is.
    await this.prisma.spaceRole.createMany({
      data: Object.values(SystemRole).map((systemKey) => ({ spaceId, systemKey, name: SYSTEM_ROLE_NAMES[systemKey], nameKey: searchKey(SYSTEM_ROLE_NAMES[systemKey]) })),
      skipDuplicates: true,
    });

    // One statement: a priority that already has its hours keeps them.
    await this.prisma.slaPolicy.createMany({
      data: Object.values(Priority).map((priority) => ({ spaceId, priority, hours: INITIAL_SLA[priority] })),
      skipDuplicates: true,
    });

    if (options.modules && (await this.prisma.systemModule.count({ where: { spaceId } })) === 0) {
      // The unique index of the modules compares the keys of their names: each one goes with its own.
      await this.prisma.systemModule.createMany({
        data: INITIAL_MODULES.map((name) => ({ spaceId, name, nameKey: searchKey(name) })),
        skipDuplicates: true,
      });
    }
  }

  /**
   * On every start: gives each space that is open, suspended ones too, the system roles and the hours of
   * the SLA it lacks, whatever its id. Never its modules. With no space, it does nothing. Space is a
   * global table: read without a space.
   */
  async provisionAll(): Promise<void> {
    const spaces = await this.prisma.space.findMany({ where: OPEN_SPACE, select: { id: true }, orderBy: { id: 'asc' } });
    for (const { id } of spaces) await this.provision(id);
  }
}
