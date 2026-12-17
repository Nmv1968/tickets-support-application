import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { FIRST_SPACE } from '../../support/accounts';
import { Api } from '../../support/api';
import type { Role, TestUser, TicketInput } from '../../support/api';
import { openConsole } from '../../support/console';
import { ADMIN_PASSWORD, ADMIN_USERNAME, E2E_DIR, TIME_ZONE } from '../../support/env';
import { expect, test } from '../../support/fixtures';
import { settled, trackApi } from '../../support/screens';
import { selectorTitle } from '../../support/spaces';
import { casePanel, caseRow } from '../../support/ui';

// The images of the README, docs/img/: `npm run screenshots`, on a stack of `npm run stack:up` that nothing
// else used. It is not a test of the application and the CI does not run it. Only invented data, as in every test.

const ADMIN = { username: ADMIN_USERNAME, password: ADMIN_PASSWORD };
const SIZE = { width: 1440, height: 900 };

const TYPES = { failure: ['Fallo del sistema', '#b91c1c'], training: ['Capacitación', '#c2410c'], setup: ['Configuración', '#0f766e'], doubt: ['Duda del usuario', '#1d4ed8'] } as const;

interface Sample {
  /** Days before today. */
  ago: number;
  time?: string;
  company: string;
  module: string;
  description: string;
  status?: TicketInput['status'];
  priority?: TicketInput['priority'];
  people: string[];
  types: (keyof typeof TYPES)[];
  /** The day promised to the client, in days from today. */
  promised?: number;
  minutes: [estimated: number, spent: number];
  note?: string;
}

/** From the oldest to the newest: the list of cases starts by the last one. */
const CASES: Sample[] = [
  { ago: 172, company: 'Café Montaña', module: 'Ventas', description: 'La impresora de la barra no recibe los pedidos', status: 'RESOLVED', priority: 'HIGH', people: ['Ana Torres'], types: ['setup'], minutes: [60, 45], note: 'Se cambió la dirección de la impresora.' },
  { ago: 165, company: 'Hotel Mirador', module: 'Inventario', description: 'El conteo físico no descuenta las bajas', status: 'RESOLVED', priority: 'MEDIUM', people: ['Luis Mora'], types: ['failure'], minutes: [90, 80] },
  { ago: 141, company: 'AgroVerde', module: 'Compras', description: 'Piden registrar una compra en otra moneda', status: 'RESOLVED', priority: 'LOW', people: ['Carla Ruiz'], types: ['training'], minutes: [45, 30] },
  { ago: 136, company: 'Farmacia Vida', module: 'Inventario', description: 'No cuadra el saldo de un producto por lotes', status: 'RESOLVED', priority: 'HIGH', people: ['Ana Torres', 'Luis Mora'], types: ['failure'], minutes: [120, 95] },
  { ago: 131, company: 'Constructora Roble', module: 'Contabilidad y finanzas', description: 'El balance sale con una cuenta en negativo', status: 'RESOLVED', priority: 'HIGH', people: ['Luis Mora'], types: ['doubt'], minutes: [90, 60] },
  { ago: 127, company: 'Hotel Mirador', module: 'Ventas', description: 'Quieren cobrar una parte en efectivo y otra con tarjeta', status: 'RESOLVED', priority: 'LOW', people: ['Carla Ruiz'], types: ['training'], minutes: [30, 25] },
  { ago: 108, company: 'Café Montaña', module: 'Recursos humanos / Nómina', description: 'El rol de pagos no toma las horas extra', status: 'RESOLVED', priority: 'MEDIUM', people: ['Ana Torres'], types: ['setup'], minutes: [90, 70] },
  { ago: 101, company: 'AgroVerde', module: 'Impuestos', description: 'Falta un código en el reporte de retenciones', status: 'RESOLVED', priority: 'MEDIUM', people: ['Diego Paredes'], types: ['setup'], minutes: [60, 40] },
  { ago: 96, company: 'Taller Mecánico Andes', module: 'Órdenes de trabajo', description: 'La orden no deja agregar un repuesto agotado', status: 'RESOLVED', priority: 'MEDIUM', people: ['Luis Mora'], types: ['doubt'], minutes: [45, 35] },
  { ago: 79, company: 'Hotel Mirador', module: 'Ventas', description: 'El descuento por grupo se aplica dos veces', priority: 'MEDIUM', people: ['Carla Ruiz'], types: ['failure'], minutes: [120, 60] },
  { ago: 74, company: 'Librería Papiro', module: 'Inventario', description: 'Capacitación para registrar ingresos por código de barras', status: 'RESOLVED', priority: 'LOW', people: ['Carla Ruiz', 'Diego Paredes'], types: ['training'], minutes: [120, 110] },
  { ago: 70, company: 'Clínica San Rafael', module: 'Facturación electrónica', description: 'Una factura rechazada no se puede volver a enviar', status: 'RESOLVED', priority: 'CRITICAL', people: ['Ana Torres'], types: ['failure'], minutes: [60, 75] },
  { ago: 52, company: 'Café Montaña', module: 'Ventas', description: 'Quieren ocultar los productos sin precio', priority: 'LOW', people: ['Diego Paredes'], types: ['setup'], minutes: [45, 0] },
  { ago: 45, company: 'Ferretería El Tornillo', module: 'Ventas', description: 'Las notas de crédito no rebajan el saldo del cliente', status: 'RESOLVED', priority: 'MEDIUM', people: ['Ana Torres'], types: ['failure'], minutes: [90, 60], note: 'Se recalculó el saldo y quedó bien.' },
  { ago: 40, company: 'Constructora Roble', module: 'Caja y bancos', description: 'Capacitación del módulo de conciliación bancaria', priority: 'LOW', people: ['Carla Ruiz'], types: ['training'], minutes: [120, 60], note: 'Falta la segunda sesión.' },
  { ago: 24, company: 'Farmacia Vida', module: 'Inventario', description: 'La alerta de productos por caducar no llega por correo', status: 'RESOLVED', priority: 'MEDIUM', people: ['Diego Paredes'], types: ['setup'], minutes: [60, 50], note: 'El correo estaba mal escrito.' },
  { ago: 18, company: 'Taller Mecánico Andes', module: 'Órdenes de trabajo', description: 'Quieren ver el historial de órdenes por placa del vehículo', status: 'RESOLVED', priority: 'LOW', people: ['Luis Mora'], types: ['doubt'], minutes: [30, 20], note: 'Se mostró dónde está el filtro.' },
  { ago: 9, time: '09:40', company: 'Ferretería El Tornillo', module: 'Facturación electrónica', description: 'La factura electrónica queda en estado "en proceso" y no se autoriza', priority: 'CRITICAL', people: ['Ana Torres', 'Luis Mora'], types: ['setup', 'doubt'], promised: 0, minutes: [60, 50], note: 'El certificado venció ayer. El cliente va a enviar el nuevo.' },
  { ago: 8, company: 'Café Montaña', module: 'Caja y bancos', description: 'No pueden iniciar sesión dos cajeros después de cambiar la contraseña', status: 'RESOLVED', priority: 'HIGH', people: ['Ana Torres'], types: ['doubt'], minutes: [20, 15], note: 'Usaban la contraseña anterior.' },
  { ago: 7, company: 'Clínica San Rafael', module: 'Contabilidad y finanzas', description: 'El reporte de cuentas por cobrar no muestra los abonos parciales', priority: 'HIGH', people: ['Carla Ruiz', 'Diego Paredes'], types: ['failure'], promised: 2, minutes: [120, 90], note: 'Se envió el caso a desarrollo con dos ejemplos.' },
  { ago: 5, company: 'AgroVerde', module: 'Inventario', description: 'Piden cargar 1.200 productos nuevos desde una hoja de Excel', priority: 'MEDIUM', people: ['Carla Ruiz'], types: ['training'], minutes: [60, 20], note: 'Se envió la plantilla. Esperando el archivo del cliente.' },
  { ago: 3, company: 'Transportes Rápidos del Sur', module: 'Órdenes de trabajo', description: 'La impresión de la orden de trabajo sale cortada en hoja A5', priority: 'MEDIUM', people: ['Luis Mora'], types: ['setup'], promised: -1, minutes: [45, 30], note: 'Ajuste de márgenes en el formato de impresión.' },
  { ago: 2, company: 'Hotel Mirador', module: 'Ventas', description: 'Error "sesión expirada" cada pocos minutos en la tableta del restaurante', status: 'UNRESOLVED', priority: 'HIGH', people: ['Ana Torres', 'Diego Paredes'], types: ['setup'], minutes: [60, 40], note: 'La tableta tiene la hora mal configurada. Se coordinó una visita.' },
  { ago: 1, time: '08:15', company: 'Librería Papiro', module: 'Ventas', description: 'Quieren emitir notas de crédito parciales por devolución de un solo libro', priority: 'LOW', people: ['Carla Ruiz'], types: ['training', 'doubt'], minutes: [30, 15], note: 'Se explicó el procedimiento por teléfono. Falta la prueba en su sistema.' },
  { ago: 1, company: 'Boutique Luna', module: 'Contabilidad y finanzas', description: 'Las ventas del fin de semana no se sincronizan con contabilidad', status: 'UNRESOLVED', priority: 'CRITICAL', people: ['Luis Mora'], types: ['failure'], minutes: [90, 30] },
  { ago: 0, time: '10:05', company: 'Boutique Luna', module: 'Inventario', description: 'No aparece el botón para exportar el inventario a Excel', status: 'RESOLVED', priority: 'MEDIUM', people: ['Carla Ruiz', 'Luis Mora'], types: ['setup'], minutes: [20, 10], note: 'El usuario no tenía el permiso de exportación. Se activó en su perfil.' },
];

/** A day as the API reads it, that many days after today in the zone of the application. */
const day = (offset: number): string => new Date(Date.now() + offset * 86_400_000).toLocaleDateString('en-CA', { timeZone: TIME_ZONE });

const unique = <T>(values: T[]): T[] => [...new Set(values)];

/** The cases and the catalogs they name, in the space `api` works in. */
async function fill(api: Api): Promise<void> {
  const ids = new Map<string, number>();
  for (const name of unique(CASES.map((sample) => sample.company)).sort()) ids.set(name, (await api.createCompany(name)).id);
  for (const name of unique(CASES.flatMap((sample) => sample.people)).sort()) ids.set(name, (await api.createAssignee(name)).id);
  for (const [key, [name, color]] of Object.entries(TYPES)) ids.set(key, (await api.createSupportType(name, color)).id);
  for (const { id, name } of await api.get<{ id: number; name: string }[]>('/api/modules')) ids.set(`module:${name}`, id);
  for (const sample of CASES) {
    await api.send('POST', '/api/tickets', {
      date: day(-sample.ago),
      time: sample.time,
      companyId: ids.get(sample.company),
      moduleId: ids.get(`module:${sample.module}`),
      description: sample.description,
      status: sample.status ?? 'PENDING',
      priority: sample.priority,
      assigneeIds: sample.people.map((name) => ids.get(name)),
      supportTypeIds: sample.types.map((key) => ids.get(key)),
      promisedDate: sample.promised === undefined ? undefined : day(sample.promised),
      estimatedMinutes: sample.minutes[0],
      spentMinutes: sample.minutes[1],
      note: sample.note,
    });
  }
}

test('las capturas del README', async ({ pageAs }) => {
  test.setTimeout(180_000);
  const api = await Api.loggedIn(ADMIN);
  expect((await api.spaces()).length === 1 && (await api.get<{ total: number }>('/api/tickets')).total === 0, 'hace falta una pila recién levantada: npm run stack:down && npm run stack:up').toBe(true);
  const [admin] = await api.get<{ id: number }[]>('/api/users');
  await api.send('PATCH', `/api/users/${admin!.id}`, { name: 'Administrador' });
  await fill(api);

  /** Writes docs/img/<name>.png once the screen has what it asked for, without the pointer over anything. */
  const shoot = async (page: Page, name: string): Promise<void> => {
    await page.mouse.move(SIZE.width - 1, SIZE.height - 1);
    await settled(page);
    await page.screenshot({ path: join(E2E_DIR, '..', 'docs', 'img', `${name}.png`), animations: 'disabled', caret: 'hide' });
  };
  const browse = async (user: Pick<TestUser, 'username' | 'password'>, options: Parameters<typeof pageAs>[1] = {}): Promise<Page> => {
    const page = await pageAs(user, { viewport: SIZE, reducedMotion: 'reduce', ...options });
    await trackApi(page);
    return page;
  };

  // An installation of a single team, as most are: no screen names a space.
  const page = await browse(ADMIN);
  const newest = `SOP-${String(CASES.length).padStart(5, '0')}`;
  await page.goto('/casos');
  await expect(page.getByRole('row').filter({ hasText: newest })).toBeVisible();
  await shoot(page, 'casos');
  // From the list, and not by looking it up: the other cases stay behind the panel.
  await caseRow(page, 'SOP-00018').click();
  await expect(casePanel(page).getByText('SOP-00018')).toBeVisible();
  await shoot(page, 'caso');
  await page.goto('/casos');
  await page.getByRole('button', { name: 'Importar' }).click();
  await expect(page.getByRole('dialog', { name: 'Importar hoja de casos' })).toBeVisible();
  await shoot(page, 'importar');
  await page.goto('/tablero');
  await expect(page.getByText(newest)).toBeVisible();
  await shoot(page, 'tablero');
  const dark = await browse(ADMIN, { colorScheme: 'dark' });
  await dark.goto('/dashboard');
  await expect(dark.getByRole('img', { name: 'Casos por módulo' })).toBeVisible();
  await shoot(dark, 'dashboard');

  // The roles of the team, its people, and what the audit says of them.
  const reading = await api.createRole('Solo lectura', ['casos.ver', 'dashboard.ver']);
  const closing = await api.createRole('Cierre de casos', ['casos.ver', 'casos.cerrar', 'dashboard.ver', 'exportar']);
  const leading = await api.createRole('Coordinación', ['casos.ver', 'casos.editar', 'casos.cerrar', 'casos.archivar', 'dashboard.ver', 'importar', 'exportar', 'catalogos.editar', 'config.sla', 'usuarios.gestionar']);
  const people: Record<string, TestUser> = {};
  for (const [username, name, role] of [['ana.torres', 'Ana Torres', 'ADMIN'], ['luis.mora', 'Luis Mora', 'AGENT'], ['carla.ruiz', 'Carla Ruiz', leading], ['diego.paredes', 'Diego Paredes', closing], ['elena.vega', 'Elena Vega', reading]] as const) {
    people[username] = await api.createUser({ username, name, password: randomBytes(12).toString('hex') }, role);
  }
  await page.goto('/configuracion');
  await page.getByRole('tab', { name: 'Roles', exact: true }).click();
  await expect(page.getByRole('tabpanel').getByText('Solo lectura')).toBeVisible();
  await shoot(page, 'roles');

  const ana = await Api.loggedIn(people['ana.torres']!);
  const companies = await ana.get<{ id: number; name: string }[]>('/api/companies');
  const renamed = companies.find((company) => company.name === 'Transportes Rápidos del Sur')!;
  await ana.send('PATCH', `/api/companies/${renamed.id}`, { name: 'Transportes del Sur S.A.' });
  await ana.createAssignee('Marta León');
  await ana.send('PUT', '/api/settings/reminders', { staleHours: 72, promiseSoonDays: 2 });
  await ana.download('/api/export/xlsx?status=PENDING');
  const luis = await Api.loggedIn(people['luis.mora']!);
  await luis.createSupportType('Mejora solicitada', '#7e22ce');
  await page.getByRole('tab', { name: 'Auditoría', exact: true }).click();
  await expect(page.getByRole('list', { name: 'Eventos de auditoría' }).locator('[data-audit]').first()).toBeVisible();
  await shoot(page, 'auditoria');

  // Several teams: what each person chooses from, and the console.
  const teams: [slug: string, name: string, cases: number, members: [string, Role][]][] = [
    ['equipo-norte', 'Equipo Norte', 7, [['ana.torres', 'AGENT'], ['luis.mora', 'ADMIN']]],
    ['equipo-sur', 'Equipo Sur', 4, [['ana.torres', 'ADMIN'], ['carla.ruiz', 'AGENT'], ['diego.paredes', 'AGENT']]],
    ['proyecto-piloto', 'Proyecto piloto', 2, [['elena.vega', 'ADMIN']]],
  ];
  for (const [slug, name, cases, members] of teams) {
    const space = await api.createSpace({ slug, name });
    const inside = await Api.loggedIn(ADMIN, slug);
    const company = await inside.createCompany('Empresa de ejemplo');
    for (let number = 1; number <= cases; number++) await inside.createTicket({ companyId: company.id, description: `Consulta de ejemplo ${number}` });
    for (const [username, role] of members) await api.addMember(space, people[username]!, role);
    if (slug === 'proyecto-piloto') await api.setSpaceStatus(space, 'SUSPENDED');
    await inside.dispose();
  }
  const selector = await browse(people['ana.torres']!);
  await selector.goto('/espacios');
  await expect(selectorTitle(selector)).toBeVisible();
  await shoot(selector, 'espacios');
  const console = await browse(ADMIN, { space: FIRST_SPACE.slug });
  await openConsole(console, 'Espacios');
  await shoot(console, 'consola');
  await Promise.all([api, ana, luis].map((client) => client.dispose()));
});
