import { ConflictException, Injectable } from '@nestjs/common';
import type { CanActivate, ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';
import type { AuthUser } from '../common/auth';
import { isWebClient } from '../common/own-site';
import { currentSpaceId } from '../spaces/current-space';
import { TenantPrisma } from '../spaces/tenant-prisma';

export const OLD_MCP_MESSAGE =
  'El servidor MCP que usa el asistente es de una versión anterior y en este espacio confundiría un caso con otro. Actualízalo a la versión 2 (README, «Preparar el servidor MCP») y vuelve a intentarlo.';

/** The servers that look a case up by its code: `X-Soporte-Client: mcp/2` and the ones after it. */
const KNOWS_CODES = /^mcp\/(?:[2-9]|[1-9]\d+)\b/;

/**
 * The MCP server of v1 reads the id of a case from the digits of its code. Where the space numbers by its
 * counter that id is of another case, of this space or of none: so the user of the assistant gets a 409
 * on every route that takes an id, until their server says it is a newer one (docs/multi-tenant.md,
 * phase 2). In a space that numbers by id, as the one of an installation with one space, v1 goes on working.
 */
@Injectable()
export class McpClientGuard implements CanActivate {
  constructor(private readonly prisma: TenantPrisma) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<Request & { user: AuthUser }>();
    const client = req.headers['x-soporte-client'];
    if (req.params.id === undefined || isWebClient(req) || KNOWS_CODES.test(String(client))) return true;
    const space = await this.prisma.space.findUnique({ where: { id: currentSpaceId() }, select: { lastTicketNumber: true } });
    if (space?.lastTicketNumber == null) return true;
    const user = await this.prisma.user.findUnique({ where: { id: req.user.id }, select: { isAssistant: true } });
    if (user?.isAssistant) throw new ConflictException(OLD_MCP_MESSAGE);
    return true;
  }
}
