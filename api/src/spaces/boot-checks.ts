import { SpaceStatus } from '@prisma/client';
import { spaceFolders } from '../tickets/upload-dir';
import { OWN_ROLE_HINT, readDatabaseRole, skipsRowSecurity } from './database-role';
import { purgedFolders } from './purged-folders';
import { asConsole } from './space-context';
import type { TenantPrisma } from './tenant-prisma';

/**
 * What keeps the API from starting, as the log says it, none when it may (docs/multi-tenant.md, phase 2).
 * Asked before the application starts, so nothing has moved a file nor written a row yet:
 * - folders of attachments of spaces the database does not have. Somebody restored a backup of the
 *   database from before those spaces, and the next ones made would take their ids, and their files. The
 *   folder of a space that was deleted is not one of those, though its row goes first (purged-folders.ts).
 * - more than one space with a role that row-level security does not hold.
 */
export function bootProblems(prisma: TenantPrisma): Promise<string[]> {
  return asConsole(async () => {
    const problems: string[] = [];
    // The deleted ones too: a space whose files are not gone yet is still there.
    const spaces = await prisma.space.findMany({ select: { id: true, status: true, deletedAt: true } });

    const known = new Set([...spaces.map(({ id }) => id), ...(await purgedFolders(prisma))]);
    const unknown = (await spaceFolders()).filter((id) => !known.has(id));
    if (unknown.length > 0) {
      problems.push(
        `La carpeta de adjuntos (UPLOAD_DIR) tiene archivos de espacios que no están en la base de datos: ${unknown.join(', ')}. ` +
          'Suele pasar al restaurar un respaldo de la base de datos hecho antes de crear esos espacios (uno de la versión 1, por ejemplo) sobre una instalación que ya tenía varios. ' +
          'Restaura un respaldo de la base de datos que los incluya. Si de verdad quieres seguir sin ellos, saca primero esas carpetas de UPLOAD_DIR: un espacio nuevo tomaría sus archivos.',
      );
    }

    // Not one whose import was cut short: nobody works in it, and this start takes it away (`SpaceImports`).
    if (spaces.filter(({ status, deletedAt }) => deletedAt === null && status !== SpaceStatus.IMPORTING).length > 1) {
      const role = await readDatabaseRole(prisma);
      if (skipsRowSecurity(role)) {
        problems.push(
          `La instalación tiene más de un espacio y la API se conecta a la base de datos como «${role.user}», ${role.superuser ? 'que es superusuario' : 'que tiene BYPASSRLS'}: ` +
            `la seguridad por filas (RLS), que separa los datos de los espacios, no se le aplica. ${OWN_ROLE_HINT}`,
        );
      }
    }
    return problems;
  });
}
