import { Injectable, Logger } from '@nestjs/common';
import type { OnApplicationBootstrap } from '@nestjs/common';
import { decryptSecret, encryptSecret, isTiedToPlace } from '../common/crypto';
import { lockEdit } from '../spaces/edit-lock';
import { withSpace } from '../spaces/space-context';
import { TenantPrisma } from '../spaces/tenant-prisma';
import type { ScopedClient } from '../spaces/tenant-prisma';

/**
 * What the stored key of a provider is tied to (`encryptSecret`): the space and the provider it was saved
 * for. Copied to the row of another space, or of another provider, it does not read.
 */
export const aiKeyPlace = (spaceId: number, provider: string): string => `ai-key:${spaceId}:${provider}`;

/**
 * Stores again, tied to their place (`aiKeyPlace`), the keys that v1 encrypted tied to nothing, as the
 * API starts (docs/multi-tenant.md, phase 3). Once each: on the starts after that there is nothing to do.
 * A key that cannot be read (APP_SECRET changed) stays as it is, and the log says so: the settings already
 * ask for it again. It never stops the start: until a key is stored again, the API reads it as it is.
 */
@Injectable()
export class AiKeysUpgrade implements OnApplicationBootstrap {
  private readonly logger = new Logger(AiKeysUpgrade.name);

  constructor(private readonly prisma: TenantPrisma) {}

  async onApplicationBootstrap(): Promise<void> {
    try {
      const spaces = await this.prisma.space.findMany({ where: { deletedAt: null }, select: { id: true, name: true }, orderBy: { id: 'asc' } });
      for (const space of spaces) await this.upgrade(space);
    } catch (error) {
      this.logger.error(
        `No se pudieron volver a cifrar las API keys de la IA guardadas por la versión anterior, que siguen sirviendo. El próximo arranque lo intenta de nuevo: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /** The keys of one space, in one transaction, under the lock of the edits of its AI: one saved at the same moment is not lost. */
  private async upgrade({ id: spaceId, name }: { id: number; name: string }): Promise<void> {
    const upgraded = await withSpace(spaceId, async () => {
      if ((await this.oldKeys(this.prisma, spaceId)).length === 0) return 0;
      return this.prisma.tenantTransaction(async (tx) => {
        await lockEdit(tx, 'ai', spaceId);
        let count = 0;
        for (const { provider, apiKeyEnc, updatedAt } of await this.oldKeys(tx, spaceId)) {
          const place = aiKeyPlace(spaceId, provider);
          let apiKey: string;
          try {
            apiKey = decryptSecret(apiKeyEnc, place);
          } catch {
            this.logger.warn(
              `La API key de «${provider}» del espacio «${name}» no se puede leer (¿cambió APP_SECRET?) y se queda como está. Un administrador debe escribirla de nuevo en Configuración > IA.`,
            );
            continue;
          }
          // Nobody edited it: it keeps the date of the last edit.
          await tx.aiProviderConfig.update({ where: { spaceId_provider: { spaceId, provider } }, data: { apiKeyEnc: encryptSecret(apiKey, place), updatedAt } });
          count++;
        }
        return count;
      });
    });
    if (upgraded > 0) this.logger.log(`${upgraded} API key(s) de la IA del espacio «${name}» quedaron cifradas para ese espacio.`);
  }

  /** The keys of the space that are not tied to their place, as `db` sees them. */
  private async oldKeys(db: ScopedClient, spaceId: number): Promise<{ provider: string; apiKeyEnc: string; updatedAt: Date }[]> {
    const rows = await db.aiProviderConfig.findMany({ where: { spaceId, apiKeyEnc: { not: null } }, select: { provider: true, apiKeyEnc: true, updatedAt: true } });
    return rows.flatMap(({ apiKeyEnc, ...row }) => (apiKeyEnc !== null && !isTiedToPlace(apiKeyEnc) ? [{ ...row, apiKeyEnc }] : []));
  }
}
