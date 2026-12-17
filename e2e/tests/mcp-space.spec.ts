import { writeFileSync } from 'node:fs';
import { expect, test } from '../support/fixtures';
import type { McpServer } from '../support/mcp';

// The MCP server of the project, as an assistant has it, in an installation with several spaces
// (docs/multi-tenant.md, phase 7). With a single one, which it never names, it is in the suite "fresh". What
// its tools do in a space, and what it says of each error, are in its own tests (mcp/test).

interface Case {
  codigo: string;
  empresa: string;
  descripcion: string;
  estado: string;
}

/** What a tool answers, which must not be an error. */
async function ask<T>(server: McpServer, tool: string, args?: Record<string, unknown>): Promise<T> {
  const answer = await server.call(tool, args);
  expect(answer.isError ? answer.text : 'OK', tool).toBe('OK');
  return answer.json<T>();
}

test('dos servidores MCP, con el archivo que da la consola para cada espacio, trabajan a la vez y ninguno ve lo del otro', async ({ api, uid, newSpace, mcp }, testInfo) => {
  const spaces = [await newSpace(), await newSpace()];
  const servers = await Promise.all(
    spaces.map(async (space) => {
      // What the dialog of the console writes in its file.
      const { username, password, space: slug } = await api.createAssistant(space);
      const file = testInfo.outputPath(`soporte-${slug}.env`);
      writeFileSync(file, `MCP_USERNAME=${username}\nMCP_PASSWORD=${password}\nMCP_SPACE=${slug}\n`);
      return mcp({ SUPPORT_ENV_FILE: file });
    }),
  );

  // The same names and the same first code in both: only the space tells them apart.
  const company = `Óptica Demo ${uid}`;
  await Promise.all(
    servers.map(async (server, index) => {
      await ask(server, 'crear_empresa', { nombre: company });
      const created = await ask<Case>(server, 'crear_caso', { empresa: company, descripcion: `Caso del equipo ${index + 1} ${uid}`, observacion: `Observación del equipo ${index + 1}` });
      expect(created).toMatchObject({ codigo: 'SOP-00001', empresa: company });
    }),
  );
  await ask(servers[0], 'cerrar_caso', { caso: 'SOP-00001', respuesta_cliente: `Su caso ya está resuelto. ${uid}` });

  for (const [index, server] of servers.entries()) {
    expect(await ask(server, 'listar_catalogos')).toMatchObject({ espacio: spaces[index].name, empresas: [company] });
    const found = await ask<{ total: number; casos: Case[] }>(server, 'buscar_casos', { texto: uid });
    expect(found).toMatchObject({ total: 1, casos: [{ codigo: 'SOP-00001', estado: index === 0 ? 'Resuelto' : 'Pendiente' }] });
    expect(await ask<Case>(server, 'ver_caso', { caso: '1' })).toMatchObject({ descripcion: `Caso del equipo ${index + 1} ${uid}` });
  }
  expect((await spaces[1].api.searchTickets(uid)).map(({ status }) => status)).toEqual(['PENDING']);
});

test('a quien pasan a otro espacio mientras su servidor MCP trabaja no se le cambia un caso por el del mismo código', async ({ api, uid, newSpace, newUser, mcp }) => {
  const [first, second] = [await newSpace(), await newSpace()];
  const user = await newUser('AGENT', first);
  for (const { api: inSpace, name } of [first, second]) {
    const company = await inSpace.createCompany(`Óptica Demo ${uid}`);
    expect(await inSpace.createTicket({ companyId: company.id, description: `Caso de ${name}` })).toMatchObject({ code: 'SOP-00001' });
  }
  // Nothing names the space, as with the .env of the installation: the user is in only one.
  const server = await mcp({ SUPPORT_USERNAME: user.username, SUPPORT_PASSWORD: user.password });
  expect(await ask<Case>(server, 'ver_caso', { caso: 'SOP-00001' })).toMatchObject({ descripcion: `Caso de ${first.name}` });

  await api.addMember(second, user);
  await api.removeMember(first, user);
  const close = { caso: 'SOP-00001', respuesta_cliente: `Su caso ya está resuelto. ${uid}` };
  expect(await server.call('cerrar_caso', close)).toMatchObject({ isError: true, text: expect.stringContaining(`ya no puede trabajar en el espacio "${first.slug}" (${first.name})`) });
  for (const space of [first, second]) expect((await space.api.searchTickets(space.name)).map(({ status }) => status)).toEqual(['PENDING']);

  // Started again, it works where its user is.
  const again = await mcp({ SUPPORT_USERNAME: user.username, SUPPORT_PASSWORD: user.password });
  expect(await ask<Case>(again, 'ver_caso', { caso: 'SOP-00001' })).toMatchObject({ descripcion: `Caso de ${second.name}` });
});

test('quien está en varios espacios los tiene que nombrar, y lo que el API rechaza llega a la persona como es', async ({ api, uid, newSpace, newUser, mcp }) => {
  const [first, second, foreign] = [await newSpace(), await newSpace(), await newSpace()];
  const user = await newUser('AGENT', first);
  await api.addMember(second, user, await second.api.createRole(`Solo lectura ${uid}`, ['casos.ver']));
  const credentials = { SUPPORT_USERNAME: user.username, SUPPORT_PASSWORD: user.password };
  await first.api.createCompany(`Óptica Demo ${uid}`);

  // Without one it does nothing, and says which there are.
  const unsaid = await mcp(credentials);
  const answer = await unsaid.call('listar_catalogos');
  expect(answer.isError).toBe(true);
  expect(answer.text).toContain(`"${user.username}" puede trabajar en varios espacios`);
  for (const { slug, name } of [first, second]) expect(answer.text).toContain(`${slug} (${name})`);
  expect(answer.text).not.toContain(foreign.slug);
  expect(answer.text).toContain('SUPPORT_SPACE');

  const inFirst = await mcp({ ...credentials, SUPPORT_SPACE: first.slug });
  expect(await ask(inFirst, 'listar_catalogos')).toMatchObject({ espacio: first.name, empresas: [`Óptica Demo ${uid}`] });

  // Their role is the one they have in that space.
  const inSecond = await mcp({ ...credentials, SUPPORT_SPACE: second.slug });
  expect(await ask(inSecond, 'buscar_casos')).toEqual({ total: 0, casos: [] });
  const refused = await inSecond.call('crear_empresa', { nombre: 'Otra empresa' });
  expect(refused).toMatchObject({ isError: true, text: 'Error: No tienes permiso para hacer esto en este espacio.' });

  // One that is not theirs, and one that closes while it is at work.
  const elsewhere = await (await mcp({ ...credentials, SUPPORT_SPACE: foreign.slug })).call('listar_catalogos');
  expect(elsewhere).toMatchObject({ isError: true, text: expect.stringContaining(`no puede trabajar en el espacio "${foreign.slug}"`) });
  await api.setSpaceStatus(second, 'SUSPENDED');
  const closed = await inSecond.call('buscar_casos');
  expect(closed).toMatchObject({ isError: true, text: expect.stringContaining(`no puede trabajar en el espacio "${second.slug}"`) });
  expect(await ask(inFirst, 'buscar_casos')).toEqual({ total: 0, casos: [] });
});
