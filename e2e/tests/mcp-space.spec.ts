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

test('«mis casos» son los del responsable de quien usa el servidor MCP: el de su usuario, o el que nombra su configuración', async ({ api, uid, newSpace, newUser, mcp }, testInfo) => {
  const space = await newSpace();
  const person = await newUser('AGENT', space);
  const company = await space.api.createCompany(`Óptica Demo ${uid}`);
  const [own, other] = [await space.api.createAssignee(`Responsable Demo ${uid}`), await space.api.createAssignee(`Otra Responsable Demo ${uid}`)];
  const [ofTheirs, ofTheOther] = [
    await space.api.createTicket({ companyId: company.id, description: `Caso propio ${uid}`, assigneeIds: [own.id] }),
    await space.api.createTicket({ companyId: company.id, description: `Caso de otra persona ${uid}`, assigneeIds: [other.id] }),
  ];
  await space.api.linkAssignee(own, person);

  // With the account of the person, the user of a responsible: the login says who they are.
  const withTheirs = await mcp({ SUPPORT_USERNAME: person.username, SUPPORT_PASSWORD: person.password });
  expect(await ask(withTheirs, 'listar_catalogos')).toMatchObject({ tu_responsable: own.name });
  expect(await ask(withTheirs, 'buscar_casos', { mios: true })).toMatchObject({ total: 1, casos: [{ codigo: ofTheirs.code }] });

  // With the file of the console, of the assistant, who is nobody's: the person is asked, unless the configuration names theirs.
  const { username, password, space: slug } = await api.createAssistant(space);
  const file = testInfo.outputPath(`soporte-${slug}.env`);
  writeFileSync(file, `MCP_USERNAME=${username}\nMCP_PASSWORD=${password}\nMCP_SPACE=${slug}\n`);
  const assistant = await mcp({ SUPPORT_ENV_FILE: file });
  expect(await ask(assistant, 'listar_catalogos')).not.toHaveProperty('tu_responsable');
  expect(await assistant.call('buscar_casos', { mios: true })).toMatchObject({ isError: true, text: expect.stringContaining('SUPPORT_RESPONSIBLE') });
  const named = await mcp({ SUPPORT_ENV_FILE: file, SUPPORT_RESPONSIBLE: other.name });
  expect(await ask(named, 'listar_catalogos')).toMatchObject({ tu_responsable: other.name });
  expect(await ask(named, 'buscar_casos', { mios: true })).toMatchObject({ total: 1, casos: [{ codigo: ofTheOther.code }] });
});
