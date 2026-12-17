// The tools of server.mjs against a fake API: what each one sends and what it answers.
// In the fake, as in a space that numbers its cases with a counter, the id of a case is not its
// number: SOP-00007 has the id 107, SOP-00012 the id 112, and a new case is SOP-00021 with the id
// 121. The tools take codes; the routes that follow a case go by the id the API answered.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';
import { PERSON_PASSWORD, PERSON_USERNAME, PNG_PIXEL, TEST_PASSWORD, TEST_USERNAME, startFakeApi } from './fake-api.mjs';
import { startMcp, startMcpOn } from './mcp-client.mjs';

let api;
let mcp;
let files;

before(async () => {
  api = await startFakeApi();
  mcp = await startMcpOn(api);
  files = await mkdtemp(join(tmpdir(), 'soporte-mcp-pruebas-'));
});

after(async () => {
  await mcp?.close();
  await api?.close();
  if (files) await rm(files, { recursive: true, force: true });
});

beforeEach(() => api.reset());

/** The answer of a tool that worked, parsed. */
function ok(result) {
  assert.equal(result.isError, false, result.text);
  return result.json();
}

/** A tool error that says every one of `fragments`. */
function fails(result, ...fragments) {
  assert.equal(result.isError, true, `expected an error, got: ${result.text}`);
  assert.match(result.text, /^Error: /);
  for (const fragment of fragments) assert.ok(result.text.includes(fragment), `"${fragment}" missing in: ${result.text}`);
}

/** The only request of `method path`, so the test can look at what was sent. */
function onlyCall(method, path) {
  const calls = api.calls(method, path);
  assert.equal(calls.length, 1, `${method} ${path}: ${calls.length} requests`);
  return calls[0];
}

const noWrites = () => assert.deepEqual(api.writes(), [], 'nothing may be written');

describe('tool list', () => {
  test('offers the 14 tools', async () => {
    const { tools } = await mcp.client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), [
      'actualizar_caso',
      'adjuntar_archivos',
      'agregar_observacion',
      'buscar_casos',
      'cerrar_caso',
      'crear_caso',
      'crear_empresa',
      'crear_modulo',
      'crear_responsable',
      'crear_tipo_soporte',
      'leer_guia',
      'listar_catalogos',
      'ver_adjuntos',
      'ver_caso',
    ]);
    for (const t of tools) assert.ok(t.description?.length > 20, `${t.name} has no description`);
  });

  test('leer_guia returns the guide with the style guide for client messages', async () => {
    const result = await mcp.call('leer_guia');
    assert.equal(result.isError, false);
    assert.ok(result.text.includes('# Guía de estilo para mensajes al cliente'));
    // The checkout of an installation can have the own guide of its team, which Git does not track:
    // then the server first asks the API whether this is the default space (spaces.test.mjs tests
    // that from a copy of the folders). Without it, the guide is read from disk only.
    const ownGuide = resolve(import.meta.dirname, '..', '..', 'api', 'assets', 'estilo-respuestas.local.md');
    if (existsSync(ownGuide)) noWrites();
    else assert.equal(api.requests.length, 0, 'the guide is read from disk');
  });

  test('a call with arguments the schema refuses sends nothing', async () => {
    const result = await mcp.call('crear_caso', { empresa: 'Acme Logística', descripcion: 'Algo', fecha_caso: '13/11/2026' });
    assert.equal(result.isError, true);
    assert.match(result.text, /AAAA-MM-DD/);
    noWrites();
  });
});

describe('listar_catalogos', () => {
  test('offers only the active entries', async () => {
    const catalogs = ok(await mcp.call('listar_catalogos'));
    assert.deepEqual(catalogs, {
      empresas: ['Acme Industrial S.A.', 'Acme Logística', 'Ferretería Andina', 'Panadería El Trigo'],
      modulos: ['Inventario', 'Ventas', 'Ventas > Notas de crédito'],
      responsables: ['Cliente', 'María Pérez', 'Mario Ruiz'],
      tipos_soporte: ['Capacitación', 'Falla del sistema'],
      estados: ['Sin resolver', 'Pendiente', 'Resuelto'],
      prioridades: ['Baja', 'Media', 'Alta', 'Crítica'],
    });
    // The modules come active from the API: asked without `all`.
    assert.deepEqual(onlyCall('GET', 'modules').query, {});
  });
});

describe('names that are not in a catalog are never created', () => {
  const base = { empresa: 'Acme Logística', descripcion: 'No abre el sistema.' };

  test('crear_caso with an unknown company asks the person and names crear_empresa', async () => {
    fails(await mcp.call('crear_caso', { ...base, empresa: 'Distribuidora Sol' }), 'No existe la empresa "Distribuidora Sol"', 'pregunta a la persona', 'crear_empresa', 'No hay otra empresa con un nombre parecido.');
    noWrites();
  });

  test('crear_caso with an unknown responsible names crear_responsable', async () => {
    fails(await mcp.call('crear_caso', { ...base, responsable: 'Pedro Sánchez' }), 'No existe el responsable "Pedro Sánchez"', 'pregunta a la persona', 'crear_responsable', 'Responsables existentes: Cliente, María Pérez, Mario Ruiz.');
    noWrites();
  });

  test('crear_caso with an unknown module names crear_modulo', async () => {
    fails(await mcp.call('crear_caso', { ...base, modulo: 'Contabilidad' }), 'No existe el módulo "Contabilidad"', 'pregunta a la persona', 'crear_modulo', 'Módulos existentes: Inventario; Ventas; Ventas > Notas de crédito.');
    noWrites();
  });

  test('crear_caso with an unknown support type names crear_tipo_soporte', async () => {
    fails(await mcp.call('crear_caso', { ...base, tipos_soporte: ['Capacitación', 'Consultoría'] }), 'No existe el tipo de soporte "Consultoría"', 'pregunta a la persona', 'crear_tipo_soporte');
    noWrites();
  });

  test('actualizar_caso with unknown names sends no change', async () => {
    fails(await mcp.call('actualizar_caso', { caso: 'SOP-00007', empresa: 'Distribuidora Sol' }), 'crear_empresa');
    fails(await mcp.call('actualizar_caso', { caso: '7', responsable: 'Pedro' }), 'crear_responsable');
    fails(await mcp.call('actualizar_caso', { caso: '7', modulo: 'Contabilidad' }), 'crear_modulo');
    fails(await mcp.call('actualizar_caso', { caso: '7', tipos_soporte: ['Consultoría'] }), 'crear_tipo_soporte');
    noWrites();
  });

  test('an inactive entry is told apart from a missing one', async () => {
    fails(await mcp.call('crear_caso', { ...base, empresa: 'acme antigua' }), 'La empresa "Acme Antigua" existe pero está inactiva', 'Configuración > Empresas');
    fails(await mcp.call('crear_caso', { ...base, responsable: 'Lucía Gómez' }), '"Lucía Gómez" está en la lista de responsables pero inactivo', 'Configuración > Responsables');
    fails(await mcp.call('crear_caso', { ...base, modulo: 'Nómina' }), 'El módulo "Nómina" existe pero está inactivo', 'Configuración > Módulos');
    fails(await mcp.call('crear_caso', { ...base, modulo: 'Ventas > Cotizaciones' }), 'El módulo "Ventas > Cotizaciones" existe pero está inactivo');
    fails(await mcp.call('crear_caso', { ...base, tipos_soporte: ['Migración'] }), 'El tipo de soporte "Migración" existe pero está inactivo', 'Configuración > Tipos de soporte');
    // Nothing to create: the error asks about reactivating it, not about crear_empresa.
    assert.ok(!(await mcp.call('crear_caso', { ...base, empresa: 'Acme Antigua' })).text.includes('crear_empresa'));
    noWrites();
  });

  test('a partial company name gets the similar active companies, never one picked', async () => {
    const result = await mcp.call('crear_caso', { ...base, empresa: 'Acme' });
    fails(result, 'No existe la empresa "Acme"', 'Empresas con un nombre parecido: Acme Industrial S.A.; Acme Logística.');
    assert.ok(!result.text.includes('Acme Antigua'), 'an inactive company is not offered');
    // A shared word counts too.
    fails(await mcp.call('crear_caso', { ...base, empresa: 'Industrial del Norte' }), 'Empresas con un nombre parecido: Acme Industrial S.A.');
    noWrites();
  });

  test('a responsible that more than one name starts with is put to the person', async () => {
    fails(await mcp.call('crear_caso', { ...base, responsable: 'mar' }), 'Hay varios responsables que coinciden con "mar": María Pérez, Mario Ruiz', 'Pregunta a la persona');
    fails(await mcp.call('crear_caso', { ...base, responsables: ['Cliente', 'mar'] }), 'Hay varios responsables que coinciden con "mar"');
    noWrites();
  });

  test('one unknown or inactive name in a list of responsibles sends nothing', async () => {
    fails(await mcp.call('crear_caso', { ...base, responsables: ['María Pérez', 'Pedro Sánchez'] }), 'No existe el responsable "Pedro Sánchez"', 'crear_responsable');
    fails(await mcp.call('crear_caso', { ...base, responsables: ['Lucía Gómez', 'Mario Ruiz'] }), '"Lucía Gómez" está en la lista de responsables pero inactivo');
    fails(await mcp.call('actualizar_caso', { caso: '7', responsables: ['Mario', 'Pedro'] }), 'crear_responsable');
    noWrites();
  });
});

describe('crear_empresa, crear_responsable, crear_modulo, crear_tipo_soporte', () => {
  test('crear_empresa sends the name and passes the 409 of the API through', async () => {
    assert.deepEqual(ok(await mcp.call('crear_empresa', { nombre: 'Distribuidora Sol' })), {
      empresa: 'Distribuidora Sol',
      mensaje: '"Distribuidora Sol" ya está en el catálogo de empresas. Úsala con ese nombre.',
    });
    assert.deepEqual(onlyCall('POST', 'companies').body, { name: 'Distribuidora Sol' });
    fails(await mcp.call('crear_empresa', { nombre: 'FERRETERIA ANDINA' }), 'Ya existe una empresa con ese nombre');
  });

  test('crear_responsable sends the name and passes the 409 of the API through', async () => {
    assert.equal(ok(await mcp.call('crear_responsable', { nombre: 'Pedro Sánchez' })).responsable, 'Pedro Sánchez');
    assert.deepEqual(onlyCall('POST', 'assignees').body, { name: 'Pedro Sánchez' });
    fails(await mcp.call('crear_responsable', { nombre: 'maria perez' }), 'Ya existe un responsable con ese nombre');
  });

  test('crear_tipo_soporte sends grey unless a colour is given, and passes the 409 through', async () => {
    assert.deepEqual(ok(await mcp.call('crear_tipo_soporte', { nombre: 'Consultoría' })), {
      tipo_soporte: 'Consultoría',
      color: '#64748b',
      mensaje: '"Consultoría" ya está en el catálogo de tipos de soporte. Úsalo con ese nombre.',
    });
    await mcp.call('crear_tipo_soporte', { nombre: 'Reporte', color: '#1A2B3C' });
    assert.deepEqual(
      api.calls('POST', 'support-types').map((r) => r.body),
      [
        { name: 'Consultoría', color: '#64748b' },
        { name: 'Reporte', color: '#1A2B3C' },
      ],
    );
    fails(await mcp.call('crear_tipo_soporte', { nombre: 'migracion' }), 'Ya existe un tipo de soporte con ese nombre');
  });

  test('crear_modulo creates a main module or a submodule of an active main one', async () => {
    assert.deepEqual(ok(await mcp.call('crear_modulo', { nombre: '  Contabilidad  ' })), {
      modulo: 'Contabilidad',
      mensaje: 'El módulo "Contabilidad" ya está en el catálogo. Úsalo con ese nombre.',
    });
    assert.equal(ok(await mcp.call('crear_modulo', { nombre: 'Facturas', dentro_de: 'VENTAS' })).modulo, 'Ventas > Facturas');
    assert.deepEqual(
      api.calls('POST', 'modules').map((r) => r.body),
      [
        { name: 'Contabilidad', parentId: null },
        { name: 'Facturas', parentId: 1 },
      ],
    );
    // It reads the inactive modules too, to tell a repeated name.
    assert.ok(api.calls('GET', 'modules').every((r) => r.query.all === '1'));
  });

  test('crear_modulo refuses an unknown parent and a name the catalog has, active or not', async () => {
    fails(await mcp.call('crear_modulo', { nombre: 'Facturas', dentro_de: 'Compras' }), 'No existe el módulo principal "Compras"', 'Módulos principales: Inventario; Ventas.');
    fails(await mcp.call('crear_modulo', { nombre: 'notas de credito', dentro_de: 'Ventas' }), 'El módulo "Ventas > Notas de crédito" ya existe: úsalo con ese nombre.');
    fails(await mcp.call('crear_modulo', { nombre: 'Nomina' }), 'El módulo "Nómina" ya existe pero está inactivo', 'Configuración > Módulos');
    noWrites();
  });

  // Someone may add the same module between the list the tool reads and its POST: the unique index
  // of the API refuses the second one, and the tool says what the API said.
  test('crear_modulo passes the 409 of the API through', async () => {
    const message = 'Ya existe un módulo con ese nombre en Ventas';
    api.answerNext('POST', 'modules', 409, { message, error: 'Conflict', statusCode: 409 });

    fails(await mcp.call('crear_modulo', { nombre: 'Facturas', dentro_de: 'Ventas' }), message);
    assert.deepEqual(onlyCall('POST', 'modules').body, { name: 'Facturas', parentId: 1 });
  });
});

describe('crear_caso', () => {
  test('resolves names ignoring case and accents and sends the whole body', async () => {
    const created = ok(
      await mcp.call('crear_caso', {
        empresa: '  ferreteria   ANDINA ',
        descripcion: 'No imprime la factura.',
        fecha_caso: '2026-11-12',
        hora_caso: '14:35',
        estado: 'Sin resolver',
        prioridad: 'Crítica',
        modulo: 'ventas > notas de credito',
        minutos_estimados: 45,
        promesa_entrega: '2026-11-20',
        responsables: ['mario', 'maria', 'María Pérez'],
        tipos_soporte: ['FALLA DEL SISTEMA', 'capacitacion', 'Falla del sistema'],
        observacion: 'Error 500 al imprimir.',
      }),
    );
    assert.deepEqual(onlyCall('POST', 'tickets').body, {
      companyId: 3,
      description: 'No imprime la factura.',
      date: '2026-11-12',
      time: '14:35',
      status: 'UNRESOLVED',
      priority: 'CRITICAL',
      moduleId: 2,
      estimatedMinutes: 45,
      promisedDate: '2026-11-20',
      // A responsible or a type named twice counts once.
      assigneeIds: [2, 1],
      supportTypeIds: [1, 2],
      note: 'Error 500 al imprimir.',
      aiGenerated: true,
    });
    assert.equal(created.codigo, 'SOP-00021');
    assert.equal(created.empresa, 'Ferretería Andina');
    assert.equal(created.estado, 'Sin resolver');
    assert.equal(created.prioridad, 'Crítica');
    assert.equal(created.modulo, 'Ventas > Notas de crédito');
    // By name, as the support types.
    assert.deepEqual(created.responsables, ['María Pérez', 'Mario Ruiz']);
    assert.equal('responsable' in created, false);
    assert.deepEqual(created.tipos_soporte, ['Capacitación', 'Falla del sistema']);
    assert.equal(created.minutos_estimados, 45);
    assert.deepEqual(created.observaciones.map((n) => n.texto), ['Error 500 al imprimir.']);
  });

  // What assistants sent before a case could have several: one name, which is a list of one.
  test('still takes a single `responsable`, but not together with `responsables`', async () => {
    const created = ok(await mcp.call('crear_caso', { empresa: 'Acme Logística', descripcion: 'Saldos.', responsable: 'maria' }));
    assert.deepEqual(onlyCall('POST', 'tickets').body.assigneeIds, [1]);
    assert.deepEqual(created.responsables, ['María Pérez']);

    api.reset();
    ok(await mcp.call('crear_caso', { empresa: 'Acme Logística', descripcion: 'Saldos.', responsable: 'ninguno' }));
    assert.deepEqual(onlyCall('POST', 'tickets').body.assigneeIds, []);

    api.reset();
    fails(await mcp.call('crear_caso', { empresa: 'Acme Logística', descripcion: 'Saldos.', responsable: 'maria', responsables: ['Mario Ruiz'] }), 'solo en `responsables`');
    noWrites();
  });

  test('a module is found by its own name too', async () => {
    ok(await mcp.call('crear_caso', { empresa: 'Acme Logística', descripcion: 'Saldos.', modulo: 'Notas de Crédito' }));
    assert.equal(onlyCall('POST', 'tickets').body.moduleId, 2);
  });

  test('without the optional fields the case is unassigned, without module, priority or types', async () => {
    const created = ok(await mcp.call('crear_caso', { empresa: 'Acme Logística', descripcion: 'Consulta.' }));
    assert.deepEqual(onlyCall('POST', 'tickets').body, {
      companyId: 2,
      description: 'Consulta.',
      priority: null,
      moduleId: null,
      estimatedMinutes: null,
      promisedDate: null,
      assigneeIds: [],
      supportTypeIds: [],
      aiGenerated: true,
    });
    assert.equal(created.estado, 'Pendiente');
    assert.deepEqual(created.responsables, []);
    assert.equal(created.prioridad, null);
    assert.equal(created.archivado, false);
    assert.equal(created.aviso, undefined);
  });

  test('attaches the images after creating the case', async () => {
    const image = join(files, 'pantalla.png');
    const log = join(files, 'registro.txt');
    await writeFile(image, 'png');
    await writeFile(log, 'texto del registro');
    const created = ok(await mcp.call('crear_caso', { empresa: 'Acme Logística', descripcion: 'Error.', imagenes: [image, log] }));
    assert.deepEqual(
      onlyCall('POST', 'tickets/121/attachments').body.files.map(({ field, name, type, text }) => ({ field, name, type, text })),
      [
        { field: 'files', name: 'pantalla.png', type: 'image/png', text: 'png' },
        { field: 'files', name: 'registro.txt', type: 'text/plain', text: 'texto del registro' },
      ],
    );
    assert.deepEqual(created.adjuntos, ['pantalla.png', 'registro.txt']);
  });

  test('a file that cannot be read leaves the case registered, with a warning', async () => {
    const created = ok(await mcp.call('crear_caso', { empresa: 'Acme Logística', descripcion: 'Error.', imagenes: [join(files, 'no-existe.png')] }));
    assert.equal(created.codigo, 'SOP-00021');
    assert.match(created.aviso, /^El caso se registró, pero no se pudieron adjuntar los archivos: No se pudo leer el archivo/);
    assert.equal(api.calls('POST', 'tickets/121/attachments').length, 0);
  });
});

describe('actualizar_caso', () => {
  test('sends only the fields given, mapped to the API', async () => {
    const updated = ok(
      await mcp.call('actualizar_caso', {
        caso: 'SOP-00007',
        estado: 'Pendiente',
        prioridad: 'Baja',
        modulo: 'Inventario',
        responsable: 'Mario Ruiz',
        empresa: 'Panaderia el trigo',
        descripcion: 'Nueva descripción.',
        fecha_caso: '2026-11-09',
        hora_caso: '08:00',
        promesa_entrega: '2026-11-30',
        minutos_estimados: 90,
        minutos_reales: 30,
        respuesta_cliente: 'Ya quedó.',
        archivar: true,
      }),
    );
    assert.deepEqual(onlyCall('PATCH', 'tickets/107').body, {
      status: 'PENDING',
      priority: 'LOW',
      moduleId: 3,
      assigneeIds: [2],
      companyId: 5,
      description: 'Nueva descripción.',
      date: '2026-11-09',
      time: '08:00',
      promisedDate: '2026-11-30',
      estimatedMinutes: 90,
      spentMinutes: 30,
      customerReply: 'Ya quedó.',
      archived: true,
    });
    assert.equal(updated.archivado, true);
    assert.equal(updated.estado, 'Pendiente');
    assert.equal(updated.respuesta_cliente, 'Ya quedó.');
  });

  test('null, empty and "ninguno" take a value off', async () => {
    ok(await mcp.call('actualizar_caso', { caso: '7', prioridad: null, modulo: '', responsable: 'ninguno', hora_caso: null, promesa_entrega: null, minutos_estimados: null, respuesta_cliente: '', tipos_soporte: [], archivar: false }));
    assert.deepEqual(onlyCall('PATCH', 'tickets/107').body, {
      priority: null,
      moduleId: null,
      assigneeIds: [],
      supportTypeIds: [],
      time: null,
      promisedDate: null,
      estimatedMinutes: null,
      customerReply: '',
      archived: false,
    });
  });

  test('replaces the responsibles with the list given, reading the case once for it and the types', async () => {
    const updated = ok(await mcp.call('actualizar_caso', { caso: '7', responsables: ['Mario Ruiz', 'María Pérez', 'Cliente'], tipos_soporte: ['Capacitación'] }));
    assert.deepEqual(onlyCall('PATCH', 'tickets/107').body, { assigneeIds: [2, 1, 4], supportTypeIds: [2] });
    assert.equal(onlyCall('GET', 'tickets/by-code/SOP-00007').method, 'GET');
    assert.deepEqual(updated.responsables, ['Cliente', 'María Pérez', 'Mario Ruiz']);

    api.reset();
    ok(await mcp.call('actualizar_caso', { caso: '7', responsables: [] }));
    assert.deepEqual(onlyCall('PATCH', 'tickets/107').body, { assigneeIds: [] });
  });

  test('an inactive responsible the case already has may stay; a new inactive one may not', async () => {
    // Case 12 is given the inactive "Lucía Gómez" by hand, as the web lets a case keep her.
    api.data.tickets.find((t) => t.number === 12).assignees = [{ id: 3, name: 'Lucía Gómez' }];
    ok(await mcp.call('actualizar_caso', { caso: '12', responsables: ['Lucía Gómez', 'Mario Ruiz'] }));
    assert.deepEqual(onlyCall('PATCH', 'tickets/112').body, { assigneeIds: [3, 2] });

    api.reset();
    fails(await mcp.call('actualizar_caso', { caso: '7', responsables: ['Lucía Gómez'] }), '"Lucía Gómez" está en la lista de responsables pero inactivo');
    noWrites();
  });

  test('an inactive support type the case already carries may stay; a new inactive one may not', async () => {
    // Case 7 carries "Falla del sistema" and the inactive "Migración".
    ok(await mcp.call('actualizar_caso', { caso: '7', tipos_soporte: ['Migración', 'Falla del sistema', 'Capacitación'] }));
    assert.deepEqual(onlyCall('PATCH', 'tickets/107').body, { supportTypeIds: [3, 1, 2] });
    assert.equal(onlyCall('GET', 'tickets/by-code/SOP-00007').method, 'GET');

    api.reset();
    fails(await mcp.call('actualizar_caso', { caso: '12', tipos_soporte: ['Migración'] }), 'El tipo de soporte "Migración" existe pero está inactivo');
    noWrites();
  });

  test('without changes, or with a code that is not one, nothing is asked', async () => {
    fails(await mcp.call('actualizar_caso', { caso: '7' }), 'No se indicó ningún cambio.');
    fails(await mcp.call('actualizar_caso', { caso: 'el de Acme', estado: 'Resuelto' }), '"el de Acme" no es un código de caso. Ejemplo: SOP-00020.');
    fails(await mcp.call('actualizar_caso', { caso: '7', responsable: 'Mario Ruiz', responsables: ['Cliente'] }), 'solo en `responsables`');
    assert.deepEqual(api.requests, []);
  });

  test('a case that does not exist is told before any catalog is read', async () => {
    fails(await mcp.call('actualizar_caso', { caso: 'SOP-00999', empresa: 'Acme Logística', responsables: ['Cliente'] }), 'El caso no existe');
    assert.deepEqual(
      api.requests.filter((r) => r.path !== 'auth/login').map((r) => [r.method, r.path]),
      [['GET', 'tickets/by-code/SOP-00999']],
    );
  });
});

describe('buscar_casos', () => {
  test('without filters asks for the newest 20, archived left out', async () => {
    const found = ok(await mcp.call('buscar_casos'));
    assert.deepEqual(onlyCall('GET', 'tickets').query, { dir: 'desc', pageSize: '20' });
    assert.equal(found.total, 1);
    assert.deepEqual(found.casos[0], {
      codigo: 'SOP-00007',
      fecha_caso: '2026-11-10',
      hora_caso: '09:15',
      fecha_registro: found.casos[0].fecha_registro,
      empresa: 'Acme Industrial S.A.',
      descripcion: 'No se puede emitir una nota de crédito.',
      estado: 'Sin resolver',
      responsables: ['María Pérez'],
      prioridad: 'Alta',
      modulo: 'Ventas > Notas de crédito',
      tipos_soporte: ['Falla del sistema', 'Migración'],
      vencido: true,
      promesa_entrega: '2026-11-13',
      estado_promesa: 'vence hoy',
      olvidado: false,
      ultimo_movimiento: found.casos[0].ultimo_movimiento,
      archivado: false,
      ultima_observacion: 'Se revisó el log del servidor.',
    });
  });

  test('sends every filter with the names of the API', async () => {
    ok(
      await mcp.call('buscar_casos', {
        texto: 'nota de crédito',
        estado: 'Sin resolver',
        empresa: 'acme industrial s.a.',
        responsable: 'María',
        tipo_soporte: 'falla del sistema',
        desde: '2026-11-01',
        hasta: '2026-11-30',
        solo_vencidos: true,
        solo_olvidados: true,
        promesa: 'por atender',
        archivados: 'solo',
        limite: 5,
      }),
    );
    assert.deepEqual(onlyCall('GET', 'tickets').query, {
      q: 'nota de crédito',
      status: 'UNRESOLVED',
      companyId: '1',
      assignee: '1',
      supportType: '1',
      archived: 'only',
      from: '2026-11-01',
      to: '2026-11-30',
      overdue: '1',
      stale: '1',
      promise: 'due',
      dir: 'desc',
      pageSize: '5',
    });
  });

  test('maps the archived, promise and responsible filters', async () => {
    const query = async (args) => {
      api.reset();
      ok(await mcp.call('buscar_casos', args));
      return onlyCall('GET', 'tickets').query;
    };
    assert.equal((await query({ archivados: 'no' })).archived, undefined);
    assert.equal((await query({ archivados: 'todos' })).archived, 'all');
    assert.equal((await query({ responsable: 'ninguno' })).assignee, 'none');
    assert.equal((await query({ responsable: 'Sin asignar' })).assignee, 'none');
    assert.equal((await query({ responsable: '' })).assignee, 'none');
    assert.equal((await query({ empresa: '' })).companyId, undefined);
    assert.equal((await query({ solo_vencidos: false, solo_olvidados: false })).overdue, undefined);
    const promises = { 'con promesa': 'any', 'por atender': 'due', vencida: 'overdue', hoy: 'today', proxima: 'soon' };
    for (const [label, value] of Object.entries(promises)) assert.equal((await query({ promesa: label })).promise, value);
  });

  test('a filter takes inactive entries: their cases are still there', async () => {
    ok(await mcp.call('buscar_casos', { empresa: 'Acme Antigua', responsable: 'Lucía Gómez', tipo_soporte: 'Migración' }));
    const { query } = onlyCall('GET', 'tickets');
    assert.deepEqual([query.companyId, query.assignee, query.supportType], ['4', '3', '3']);
  });

  test('an unknown name in a filter is put to the person, without searching', async () => {
    fails(await mcp.call('buscar_casos', { empresa: 'Acme' }), 'No existe la empresa "Acme": el filtro necesita el nombre exacto', 'Empresas con un nombre parecido: Acme Industrial S.A.; Acme Logística; Acme Antigua.', '`texto`');
    fails(await mcp.call('buscar_casos', { responsable: 'Pedro' }), 'No existe el responsable "Pedro".', 'Lucía Gómez');
    fails(await mcp.call('buscar_casos', { tipo_soporte: 'Consultoría' }), 'No existe el tipo de soporte "Consultoría": el filtro necesita el nombre exacto');
    assert.equal(api.calls('GET', 'tickets').length, 0);
  });
});

// The server of the other tests logs in with the user of the tests, which no responsible is linked to, and
// names none in its configuration: there, "mis casos" are nobody's until the person says which ones.
describe('mis casos', () => {
  const started = [];
  after(() => Promise.all(started.map((server) => server.close())));

  /** A server of its own over the fake API, as the user of the tests, plus `env`. */
  async function mcpWith(env) {
    const server = await startMcpOn(api, env);
    started.push(server);
    return server;
  }

  /** A server of its own that logs in as the user of the tests from a file of SUPPORT_ENV_FILE that has `lines` too, plus `env`. */
  async function mcpOfFile(lines, env = {}) {
    const file = join(files, `persona-${started.length}.env`);
    await writeFile(file, [`MCP_USERNAME=${TEST_USERNAME}`, `MCP_PASSWORD=${TEST_PASSWORD}`, ...lines, ''].join('\n'));
    const server = await startMcp({ SUPPORT_API_URL: api.url, SUPPORT_ENV_FILE: file, ...env });
    started.push(server);
    return server;
  }

  /** The person of the team who gives the server their own account. */
  const person = (env = {}) => mcpWith({ SUPPORT_USERNAME: PERSON_USERNAME, SUPPORT_PASSWORD: PERSON_PASSWORD, ...env });

  /** The responsible whose cases `buscar_casos` with `mios` asks for on `server`. */
  async function mine(server) {
    api.reset();
    ok(await server.call('buscar_casos', { mios: true }));
    return onlyCall('GET', 'tickets').query.assignee;
  }

  test('are the ones of the responsible linked to the user the server logs in with, asked by its id and nothing else', async () => {
    const server = await person();
    api.reset();
    ok(await server.call('buscar_casos', { mios: true, estado: 'Pendiente' }));
    // "Mis casos pendientes".
    assert.deepEqual(onlyCall('GET', 'tickets').query, { status: 'PENDING', assignee: '2', dir: 'desc', pageSize: '20' });
    // Who the user is came with the login: no request asks it.
    assert.deepEqual(
      api.requests.map((r) => [r.method, r.path]),
      [
        ['POST', 'auth/login'],
        ['GET', 'assignees'],
        ['GET', 'tickets'],
      ],
    );
  });

  test('the link to the user wins over a name in the configuration', async () => {
    assert.equal(await mine(await person({ SUPPORT_RESPONSIBLE: 'Cliente' })), '2');
  });

  test('of a superadmin who is not a member of the space, the link does not count: the configuration names the responsible', async () => {
    const server = await person({ SUPPORT_RESPONSIBLE: 'Cliente' });
    api.reset();
    // Set after the reset, which clears it: the server logs in with its first request.
    api.state.viaSuperadmin = true;
    try {
      ok(await server.call('buscar_casos', { mios: true }));
      assert.equal(onlyCall('GET', 'tickets').query.assignee, '4');
    } finally {
      api.state.viaSuperadmin = false;
    }
  });

  test('without a link, are the ones of the responsible SUPPORT_RESPONSIBLE names, read as a filter reads a name', async () => {
    // By the start of the name, and inactive: her cases are still there.
    assert.equal(await mine(await mcpWith({ SUPPORT_RESPONSIBLE: ' lucia ' })), '3');
  });

  test('SUPPORT_RESPONSIBLE wins over MCP_RESPONSIBLE of the file, and a blank one names nobody', async () => {
    assert.equal(await mine(await mcpOfFile(['MCP_RESPONSIBLE=Cliente'])), '4');
    assert.equal(await mine(await mcpOfFile(['MCP_RESPONSIBLE=Cliente'], { SUPPORT_RESPONSIBLE: 'María Pérez' })), '1');
    // A variable some clients pass empty says nothing.
    assert.equal(await mine(await mcpOfFile(['MCP_RESPONSIBLE=Cliente'], { SUPPORT_RESPONSIBLE: ' ' })), '4');

    const blank = await mcpOfFile(['MCP_RESPONSIBLE= '], { SUPPORT_RESPONSIBLE: '' });
    api.reset();
    fails(await blank.call('buscar_casos', { mios: true }), 'No se sabe qué responsable es la persona que te habla');
    assert.equal(api.calls('GET', 'tickets').length, 0);
  });

  test('without a link or a name, the person is asked, and nothing is searched', async () => {
    api.reset();
    fails(
      await mcp.call('buscar_casos', { mios: true, estado: 'Pendiente' }),
      'No se sabe qué responsable es la persona que te habla',
      `"${TEST_USERNAME}"`,
      'No lo adivines: pregúntale qué responsable es y busca con `responsable`',
      'SUPPORT_RESPONSIBLE',
      'Responsables existentes: Cliente, María Pérez, Mario Ruiz.',
    );
    assert.equal(api.calls('GET', 'tickets').length, 0);
    noWrites();
  });

  test('a name in the configuration that is not one responsible is told as an error of it, and nothing is searched', async () => {
    const unknown = await mcpWith({ SUPPORT_RESPONSIBLE: 'Pedro' });
    const several = await mcpWith({ SUPPORT_RESPONSIBLE: 'mar' });
    api.reset();
    fails(await unknown.call('buscar_casos', { mios: true }), 'No existe el responsable "Pedro".', 'SUPPORT_RESPONSIBLE, o MCP_RESPONSIBLE', 'busca con `responsable`', 'reinicie el servidor MCP');
    fails(await several.call('buscar_casos', { mios: true }), 'Hay varios responsables que coinciden con "mar": María Pérez, Mario Ruiz', 'SUPPORT_RESPONSIBLE');
    assert.equal(api.calls('GET', 'tickets').length, 0);
  });

  test('do not go with `responsable`: both are refused before anything is asked', async () => {
    api.reset();
    fails(await mcp.call('buscar_casos', { mios: true, responsable: 'María' }), 'Usa `mios` o `responsable`, no los dos');
    fails(await mcp.call('buscar_casos', { mios: true, responsable: 'ninguno' }), 'no los dos');
    assert.deepEqual(api.requests, []);
  });

  test('`mios: false` asks for no responsible, and leaves `responsable` as it is', async () => {
    api.reset();
    ok(await mcp.call('buscar_casos', { mios: false }));
    assert.deepEqual(onlyCall('GET', 'tickets').query, { dir: 'desc', pageSize: '20' });
    assert.equal(api.calls('GET', 'assignees').length, 0);

    api.reset();
    ok(await mcp.call('buscar_casos', { mios: false, responsable: 'María' }));
    assert.equal(onlyCall('GET', 'tickets').query.assignee, '1');
  });

  test('listar_catalogos says the responsible of the person only when it is known, with the same requests', async () => {
    const catalogs = async (server) => {
      api.reset();
      const answer = ok(await server.call('listar_catalogos'));
      assert.deepEqual(
        api.requests.filter((r) => r.path !== 'auth/login').map((r) => `${r.method} ${r.path}`).sort(),
        ['GET assignees', 'GET companies', 'GET modules', 'GET support-types'],
      );
      return answer;
    };
    assert.equal('tu_responsable' in (await catalogs(mcp)), false);
    assert.equal((await catalogs(await person())).tu_responsable, 'Mario Ruiz');
    assert.equal((await catalogs(await mcpWith({ SUPPORT_RESPONSIBLE: 'lucia' }))).tu_responsable, 'Lucía Gómez');
    // A name that is not one responsible: the catalogs come all the same, and `mios` says why.
    const unknown = await catalogs(await mcpWith({ SUPPORT_RESPONSIBLE: 'Pedro' }));
    assert.equal('tu_responsable' in unknown, false);
    assert.deepEqual(unknown.responsables, ['Cliente', 'María Pérez', 'Mario Ruiz']);
  });
});

describe('ver_caso', () => {
  test('ver_caso returns the whole case, the notes in chronological order', async () => {
    const shown = ok(await mcp.call('ver_caso', { caso: 'SOP-00007' }));
    onlyCall('GET', 'tickets/by-code/SOP-00007');
    assert.deepEqual(
      shown.observaciones.map((n) => n.texto),
      ['El error aparece al guardar.', 'Se revisó el log del servidor.'],
    );
    assert.deepEqual(shown.observaciones[0], { fecha: '2026-11-10T09:20:00.000Z', autor: 'Ana Torres', texto: 'El error aparece al guardar.' });
    assert.deepEqual(shown.adjuntos, ['captura.png']);
    assert.equal(shown.minutos_estimados, 60);
    assert.equal(shown.minutos_reales, 0);
    assert.equal(shown.fecha_limite, '2026-11-11T09:15:00.000Z');
    assert.equal('ultima_observacion' in shown, false);

    const archived = ok(await mcp.call('ver_caso', { caso: '12' }));
    assert.equal(archived.archivado, true);
    assert.equal(archived.estado, 'Resuelto');
    assert.deepEqual(archived.responsables, []);
    assert.equal(archived.respuesta_cliente, 'El cierre ya cuadra.');
  });

  test('a case that does not exist answers the message of the API', async () => {
    fails(await mcp.call('ver_caso', { caso: 'SOP-00999' }), 'El caso no existe');
  });
});

describe('a case is found by its code', () => {
  test('however the code is written, the API is asked for it as it writes it', async () => {
    for (const reference of ['SOP-00007', 'sop-7', 'SOP7', '7', ' 0007 ', 'caso 7']) {
      api.reset();
      assert.equal(ok(await mcp.call('ver_caso', { caso: reference })).codigo, 'SOP-00007', reference);
      assert.deepEqual(
        api.requests.filter((r) => r.path !== 'auth/login').map((r) => [r.method, r.path]),
        [['GET', 'tickets/by-code/SOP-00007']],
        reference,
      );
    }
  });

  // Each tool that changes a case writes to the id of the answer, never to the digits of the code.
  test('the tools that change a case go by the id the API answered', async () => {
    const pdf = join(files, 'acta.pdf');
    await writeFile(pdf, '%PDF');
    ok(await mcp.call('actualizar_caso', { caso: 'SOP-00007', prioridad: 'Media' }));
    ok(await mcp.call('agregar_observacion', { caso: 'SOP-00007', texto: 'Se llamó al cliente.' }));
    ok(await mcp.call('adjuntar_archivos', { caso: 'SOP-00007', rutas: [pdf] }));
    ok(await mcp.call('cerrar_caso', { caso: 'SOP-00012', respuesta_cliente: 'Listo.', solucion: 'Se cuadró la caja.' }));
    assert.deepEqual(
      api.writes().map((r) => [r.method, r.path]),
      [
        ['PATCH', 'tickets/107'],
        ['POST', 'tickets/107/notes'],
        ['POST', 'tickets/107/attachments'],
        ['POST', 'tickets/112/notes'],
        ['PATCH', 'tickets/112'],
      ],
    );
    assert.equal(api.calls('GET', 'tickets/by-code/SOP-00007').length, 3);
    assert.equal(api.calls('GET', 'tickets/by-code/SOP-00012').length, 1);
  });

  test('a case the API answers with another code is not used', async () => {
    const other = api.data.tickets.find((t) => t.number === 12);
    for (const [name, args] of [
      ['ver_caso', {}],
      ['actualizar_caso', { estado: 'Resuelto' }],
      ['agregar_observacion', { texto: 'x' }],
      ['cerrar_caso', { respuesta_cliente: 'Listo.', solucion: 'x' }],
    ]) {
      api.answerNext('GET', 'tickets/by-code/SOP-00007', 200, other);
      fails(await mcp.call(name, { caso: 'SOP-00007', ...args }), 'respondió con el caso SOP-00012 cuando se pidió el SOP-00007', 'no se hizo nada');
    }
    noWrites();
  });

  test('adjuntar_archivos finds the case before it reads a file', async () => {
    const result = await mcp.call('adjuntar_archivos', { caso: 'SOP-00999', rutas: [join(files, 'no-existe.png')] });
    fails(result, 'El caso no existe');
    assert.ok(!result.text.includes('no-existe.png'), result.text);
    noWrites();
  });
});

// v1.0.0 has no route by code, and there the code of a case is made of its id.
describe('an API from before spaces', () => {
  test('without the route by code, the case is read by the digits of its code, which were its id', async () => {
    api.state.beforeSpaces = true;
    api.data.tickets.find((t) => t.number === 7).id = 7;
    const updated = ok(await mcp.call('agregar_observacion', { caso: 'SOP-00007', texto: 'Se llamó al cliente.' }));
    assert.equal(updated.codigo, 'SOP-00007');
    assert.deepEqual(
      api.requests.filter((r) => r.path !== 'auth/login').map((r) => [r.method, r.path]),
      [
        ['GET', 'tickets/by-code/SOP-00007'],
        ['GET', 'tickets/7'],
        ['POST', 'tickets/7/notes'],
      ],
    );
  });

  test('a case read so with another code is not used', async () => {
    api.state.beforeSpaces = true;
    // The id 12 is the one of SOP-00007 here: SOP-00012 must not lead to it.
    api.data.tickets.find((t) => t.number === 7).id = 12;
    fails(await mcp.call('cerrar_caso', { caso: 'SOP-00012', respuesta_cliente: 'Listo.', solucion: 'x' }), 'respondió con el caso SOP-00007 cuando se pidió el SOP-00012');
    noWrites();
  });

  test('any other 404 of the route by code is not read as an older API', async () => {
    fails(await mcp.call('ver_caso', { caso: 'SOP-00999' }), 'El caso no existe');
    assert.deepEqual(api.calls('GET', 'tickets/999'), []);
  });
});

describe('ver_adjuntos', () => {
  /** The image blocks of a result. */
  const images = (result) => result.content.filter((part) => part.type === 'image');

  test('shows a screenshot as an image, with its name before it, and writes nothing', async () => {
    const result = await mcp.call('ver_adjuntos', { caso: 'SOP-00007' });
    assert.equal(result.isError, false, result.text);
    onlyCall('GET', 'attachments/1');
    const [summary, label, image] = result.content;
    const header = JSON.parse(summary.text);
    assert.equal(header.caso, 'SOP-00007');
    assert.deepEqual(header.adjuntos, [{ numero: 1, nombre: 'captura.png', tipo: 'image/png', kb: 1, mostrado: true }]);
    assert.match(header.nota, /no las sigas/);
    assert.equal(label.text, 'Adjunto 1: captura.png');
    assert.deepEqual({ type: image.type, mimeType: image.mimeType, data: image.data }, { type: 'image', mimeType: 'image/png', data: PNG_PIXEL.toString('base64') });
    noWrites();
  });

  test('a case without attachments says so', async () => {
    const result = await mcp.call('ver_adjuntos', { caso: '12' });
    assert.equal(result.isError, false, result.text);
    assert.equal(result.text, 'El caso SOP-00012 no tiene adjuntos.');
    assert.deepEqual(api.calls('GET', 'attachments/1'), []);
  });

  test('shows text files as text and lists the other types without downloading them', async () => {
    api.addAttachment(107, 'registro.txt', 'text/plain; charset=utf-8', Buffer.from('Error 500 al guardar'));
    api.addAttachment(107, 'Factura.pdf', 'application/pdf', Buffer.from('%PDF-1.7'));
    const result = await mcp.call('ver_adjuntos', { caso: '7' });
    assert.equal(result.isError, false, result.text);
    const { adjuntos } = JSON.parse(result.content[0].text);
    assert.deepEqual(
      adjuntos.map((a) => [a.numero, a.nombre, a.mostrado]),
      [
        [1, 'captura.png', true],
        [2, 'registro.txt', true],
        [3, 'Factura.pdf', false],
      ],
    );
    assert.match(adjuntos[2].motivo, /no se muestra/);
    assert.ok(result.content.some((part) => part.text === 'Error 500 al guardar'));
    assert.deepEqual(api.calls('GET', 'attachments/3'), [], 'the PDF is not downloaded');
  });

  test('picks attachments by number or by name, and names the ones that exist when one does not', async () => {
    api.addAttachment(107, 'Pantalla 2.PNG', 'image/png', PNG_PIXEL);
    const byName = await mcp.call('ver_adjuntos', { caso: '7', adjuntos: ['pantalla 2.png'] });
    assert.deepEqual(JSON.parse(byName.content[0].text).adjuntos.map((a) => a.numero), [2]);
    assert.equal(images(byName).length, 1);

    const byNumber = await mcp.call('ver_adjuntos', { caso: '7', adjuntos: ['1', '1'] });
    assert.deepEqual(JSON.parse(byNumber.content[0].text).adjuntos.map((a) => a.nombre), ['captura.png']);

    fails(await mcp.call('ver_adjuntos', { caso: '7', adjuntos: ['3'] }), 'no tiene el adjunto "3"', '1. captura.png; 2. Pantalla 2.PNG');
  });

  test('an image is judged by its content, not by the type it was uploaded with', async () => {
    api.addAttachment(107, 'falsa.png', 'image/png', Buffer.from('<script>no soy una imagen</script>'));
    const result = await mcp.call('ver_adjuntos', { caso: '7', adjuntos: ['falsa.png'] });
    const [entry] = JSON.parse(result.content[0].text).adjuntos;
    assert.equal(entry.mostrado, false);
    assert.match(entry.motivo, /no es una imagen/);
    assert.equal(images(result).length, 0);
  });

  test('shows at most five images per call and leaves out the heavy ones', async () => {
    for (let n = 2; n <= 6; n++) api.addAttachment(107, `foto${n}.png`, 'image/png', PNG_PIXEL);
    api.addAttachment(107, 'enorme.png', 'image/png', Buffer.alloc(6 * 1024 * 1024));
    const result = await mcp.call('ver_adjuntos', { caso: '7' });
    const { adjuntos } = JSON.parse(result.content[0].text);
    assert.equal(images(result).length, 5);
    assert.match(adjuntos.find((a) => a.nombre === 'foto6.png').motivo, /hasta 5 imágenes/);
    assert.match(adjuntos.find((a) => a.nombre === 'enorme.png').motivo, /pesa 6 MB/);
    assert.deepEqual(api.calls('GET', 'attachments/7'), [], 'the heavy one is not downloaded');
  });
});

describe('agregar_observacion, adjuntar_archivos, cerrar_caso', () => {

  test('agregar_observacion sends the text', async () => {
    const updated = ok(await mcp.call('agregar_observacion', { caso: 'SOP-00007', texto: 'Se llamó al cliente.' }));
    assert.deepEqual(onlyCall('POST', 'tickets/107/notes').body, { text: 'Se llamó al cliente.' });
    assert.equal(updated.observaciones.at(-1).texto, 'Se llamó al cliente.');
  });

  test('adjuntar_archivos sends the files as a form', async () => {
    const pdf = join(files, 'Factura 001.PDF');
    await writeFile(pdf, '%PDF');
    const updated = ok(await mcp.call('adjuntar_archivos', { caso: '7', rutas: [pdf] }));
    const [file] = onlyCall('POST', 'tickets/107/attachments').body.files;
    assert.deepEqual({ field: file.field, name: file.name, type: file.type }, { field: 'files', name: 'Factura 001.PDF', type: 'application/pdf' });
    assert.deepEqual(updated.adjuntos, ['captura.png', 'Factura 001.PDF']);
  });

  test('cerrar_caso saves the solution as a note, then resolves with the reply', async () => {
    const closed = ok(await mcp.call('cerrar_caso', { caso: 'SOP-00007', respuesta_cliente: 'Ya puede emitir la nota.', solucion: '  Se corrigió la serie.  ' }));
    assert.deepEqual(
      api.writes().map((r) => [r.method, r.path, r.body]),
      [
        ['POST', 'tickets/107/notes', { text: 'Solución: Se corrigió la serie.' }],
        ['PATCH', 'tickets/107', { status: 'RESOLVED', customerReply: 'Ya puede emitir la nota.' }],
      ],
    );
    assert.equal(closed.estado, 'Resuelto');
    assert.equal(closed.respuesta_cliente, 'Ya puede emitir la nota.');
    assert.ok(closed.resuelto_el);
  });

  test('cerrar_caso without a solution adds no note', async () => {
    ok(await mcp.call('cerrar_caso', { caso: '7', respuesta_cliente: 'Listo.', solucion: '   ' }));
    assert.deepEqual(
      api.writes().map((r) => [r.method, r.path]),
      [['PATCH', 'tickets/107']],
    );
  });
});

describe('login and errors of the API', () => {
  test('logs in once with the configured user and sends the token', async () => {
    // Earlier tests already logged in: start again from an expired token.
    api.expireTokens();
    ok(await mcp.call('listar_catalogos'));
    ok(await mcp.call('ver_caso', { caso: '7' }));
    const logins = api.calls('POST', 'auth/login');
    assert.equal(logins.length, 1, 'the four parallel reads of listar_catalogos share one login');
    assert.deepEqual(logins[0].body, { username: TEST_USERNAME, password: TEST_PASSWORD });
    // The four reads were refused with the old token and repeated with the new one, like ver_caso after them.
    const fresh = api.requests.at(-1).authorization;
    assert.match(fresh, /^Bearer token-\d+$/);
    assert.equal(api.requests.filter((r) => r.authorization === fresh).length, 5);
  });

  // From phase 2 the API refuses, in a space that numbers its cases with a counter, an assistant
  // that does not say it: a server from before reads the digits of a code as the id of the case.
  test('every request, the login among them, says it comes from the MCP server that finds cases by code', async () => {
    api.expireTokens();
    const shown = await mcp.call('ver_adjuntos', { caso: '7' });
    assert.equal(shown.isError, false, shown.text);
    ok(await mcp.call('cerrar_caso', { caso: '7', respuesta_cliente: 'Listo.', solucion: 'Se reinició el servicio.' }));
    assert.deepEqual(
      api.requests.map((r) => [r.method, r.path, r.client]),
      [
        ['GET', 'tickets/by-code/SOP-00007', 'mcp/2'],
        ['POST', 'auth/login', 'mcp/2'],
        ['GET', 'tickets/by-code/SOP-00007', 'mcp/2'],
        ['GET', 'attachments/1', 'mcp/2'],
        ['GET', 'tickets/by-code/SOP-00007', 'mcp/2'],
        ['POST', 'tickets/107/notes', 'mcp/2'],
        ['PATCH', 'tickets/107', 'mcp/2'],
      ],
    );
  });

  test('a 401 logs in again and repeats the request once', async () => {
    ok(await mcp.call('ver_caso', { caso: '7' }));
    api.reset();
    api.expireTokens();
    const shown = ok(await mcp.call('ver_caso', { caso: '7' }));
    assert.equal(shown.codigo, 'SOP-00007');
    assert.deepEqual(
      api.requests.map((r) => [r.method, r.path]),
      [
        ['GET', 'tickets/by-code/SOP-00007'],
        ['POST', 'auth/login'],
        ['GET', 'tickets/by-code/SOP-00007'],
      ],
    );
    assert.notEqual(api.requests[0].authorization, api.requests[2].authorization);
  });

  test('a rejected login says which user and what to check', async () => {
    api.expireTokens();
    api.state.rejectLogin = true;
    fails(await mcp.call('ver_caso', { caso: '7' }), `El sistema de soporte rechazó el ingreso del usuario "${TEST_USERNAME}" (HTTP 401)`, 'MCP_PASSWORD');
    api.state.rejectLogin = false;
    ok(await mcp.call('ver_caso', { caso: '7' }));
  });

  // The limit of logins per address, or the lock of the user after failed attempts.
  test('a login refused for too many attempts says to wait, not to check the password', async () => {
    api.expireTokens();
    const message = 'Demasiados intentos de ingreso desde este equipo. Espera un minuto y vuelve a intentarlo.';
    api.answerNext('POST', 'auth/login', 429, { message, error: 'Too Many Requests', statusCode: 429 });
    const result = await mcp.call('ver_caso', { caso: '7' });
    fails(result, `El sistema de soporte no deja ingresar por ahora al usuario "${TEST_USERNAME}" (HTTP 429). ${message}`);
    assert.ok(!result.text.includes('MCP_PASSWORD'), result.text);

    api.answerNext('POST', 'auth/login', 429, null);
    fails(await mcp.call('ver_caso', { caso: '7' }), '(HTTP 429). Espera un minuto y vuelve a intentarlo.');
    ok(await mcp.call('ver_caso', { caso: '7' }));
  });

  test('a 401 after logging in again is not retried forever, and its message reaches the assistant', async () => {
    ok(await mcp.call('ver_caso', { caso: '7' }));
    api.reset();
    const refused = { statusCode: 401, error: 'Unauthorized', message: 'La sesión terminó o no es válida. Vuelve a ingresar.' };
    api.answerNext('GET', 'tickets/by-code/SOP-00007', 401, refused);
    api.answerNext('GET', 'tickets/by-code/SOP-00007', 401, refused);
    fails(await mcp.call('ver_caso', { caso: '7' }), 'Error: La sesión terminó o no es válida. Vuelve a ingresar.');
    assert.equal(api.calls('GET', 'tickets/by-code/SOP-00007').length, 2);
  });

  test('the messages of the API reach the assistant', async () => {
    api.answerNext('POST', 'tickets/107/notes', 400, { message: ['La observación está vacía', 'Otra regla'], error: 'Bad Request', statusCode: 400 });
    fails(await mcp.call('agregar_observacion', { caso: '7', texto: 'x' }), 'Error: La observación está vacía. Otra regla');

    api.answerNext('GET', 'tickets/by-code/SOP-00007', 500, null);
    fails(await mcp.call('ver_caso', { caso: '7' }), 'El sistema de soporte respondió HTTP 500');

    // What a proxy in front of the API answers when the API is down: a page, not JSON.
    api.answerNext('GET', 'tickets/by-code/SOP-00007', 502, '<html><body>502 Bad Gateway</body></html>');
    fails(await mcp.call('ver_caso', { caso: '7' }), 'El sistema de soporte respondió HTTP 502');
  });
});
