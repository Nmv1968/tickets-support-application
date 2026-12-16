import { markUser } from '../support/accounts';
import { login, requests } from '../support/api';
import { expect, test } from '../support/fixtures';

// The MCP server of the v1 takes the number of a code for the id of its case. With more than one space
// they are not the same, so the API answers none of its requests about a case (McpClientGuard,
// docs/multi-tenant.md phase 2). With a single space, as in the suites "fresh" and "upgrade", it goes on.

const OLD_MCP =
  'El servidor MCP que usa el asistente es de una versión anterior y en este espacio confundiría un caso con otro. Actualízalo a la versión 2 (README, «Preparar el servidor MCP») y vuelve a intentarlo.';

test('con varios espacios, un servidor MCP de la v1 recibe un error claro y no toca ningún caso', async ({ api, uid, newUser }) => {
  const assistant = await newUser();
  await markUser(assistant.id, 'isAssistant');
  const company = await api.createCompany(`Empresa ${uid}`);
  const ticket = await api.createTicket({ companyId: company.id, description: `Caso del asistente ${uid}` });
  const { token } = await login(assistant.username, assistant.password);

  // The v1 says nothing of itself.
  for (const client of [undefined, 'mcp/1']) {
    const http = await requests({ Authorization: `Bearer ${token}`, ...(client && { 'X-Soporte-Client': client }) });
    try {
      for (const [method, path, data] of [
        ['GET', `/api/tickets/${ticket.id}`],
        ['PATCH', `/api/tickets/${ticket.id}`, { status: 'RESOLVED' }],
        ['POST', `/api/tickets/${ticket.id}/notes`, { text: 'Nota del asistente' }],
      ] as const) {
        const answer = await http.fetch(path, { method, data });
        expect({ status: answer.status(), message: ((await answer.json()) as { message: string }).message }, `${method} con ${client ?? 'ninguna versión'}`).toEqual({ status: 409, message: OLD_MCP });
      }
      // What names no id is no risk: it still searches and registers.
      expect((await http.get('/api/tickets', { params: { q: uid } })).status()).toBe(200);
    } finally {
      await http.dispose();
    }
  }
  expect(await api.ticket(ticket.id)).toMatchObject({ status: 'PENDING', notes: [] });

  // The server of this version asks for the case by its code, and says which one it is.
  const http = await requests({ Authorization: `Bearer ${token}`, 'X-Soporte-Client': 'mcp/2' });
  try {
    const found = (await (await http.get(`/api/tickets/by-code/${ticket.code}`)).json()) as { id: number };
    expect(found.id).toBe(ticket.id);
    expect((await http.patch(`/api/tickets/${found.id}`, { data: { status: 'RESOLVED' } })).status()).toBe(200);
  } finally {
    await http.dispose();
  }
  expect((await api.ticket(ticket.id)).status).toBe('RESOLVED');
});
