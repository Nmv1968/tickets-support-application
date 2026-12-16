import type { Locator, Page } from '@playwright/test';
import { expect, test } from '../support/fixtures';
import { FIRST_SPACE } from '../support/accounts';
import { Api } from '../support/api';
import type { TestUser } from '../support/api';
import { consoleLink, makeConsoleShowcase, openConsole, walkConsole, watchConsole } from '../support/console';
import { layoutProblems } from '../support/layout';
import { makeRolesShowcase, walkRoles } from '../support/roles';
import { OPEN_LIST, closeSelect, makeShowcase, openFullCase, settled, trackApi, watchShowcase } from '../support/screens';
import { SHORT_SCREENS, ZOOMED_400, expectShortMenu } from '../support/short-menu';
import { enterSpace, selectorTitle, spaceEntry, spaceStrip } from '../support/spaces';
import { selectBox } from '../support/ui';

/**
 * Short screens, in the browser itself: a phone on its side (740 × 360) and a page zoomed to 400 %
 * on a laptop (320 × 200 CSS px). The bars of the app scroll away with the page there.
 *
 * - The four screens are behind "Menú", in the header: after the content, the bar of tabs was
 *   thousands of pixels down a list of cases. Whoever is in several spaces has the way to another
 *   one right after it, and nothing before.
 * - The list of every select of the case panel is whole on the screen, wherever the select is: a
 *   select of several lines (the support types of a case) left room for it on neither side, and
 *   it went past the top.
 * - The console, whose four screens fit in a bar, has it over the content there.
 * - Every control of the roles of a team, of a case as who may only read it sees it and of the alerts
 *   can be reached at 400 %.
 */

/** The selects of the case panel, by their label. */
const PANEL_SELECTS = ['Empresa', 'Estado', 'Responsables', 'Prioridad', 'Módulo', 'Tipos de soporte'];

test.describe('en una pantalla baja', () => {
  test.use({ reducedMotion: 'reduce' });

  for (const size of SHORT_SCREENS) {
    test(`a ${size.width} × ${size.height}, "Menú" en el encabezado lleva a las cuatro pantallas`, async ({ newUser, pageAs }) => {
      const page = await pageAs(await newUser(), { viewport: size });
      await expectShortMenu(page, size);
    });

    test(`a ${size.width} × ${size.height}, quien está en varios espacios tiene el mismo "Menú", y después el cambio de espacio`, async ({ api, newUser, newSpace, pageAs }) => {
      const space = await newSpace();
      const user = await newUser();
      await api.addMember(space, user);
      const page = await pageAs(user, { viewport: size, space: space.slug });
      await expectShortMenu(page, size);

      // The strip that says which space it is goes away with the page, and its link is the next stop after "Menú".
      const change = spaceStrip(page).getByRole('link', { name: 'Cambiar de espacio' });
      await expect(spaceStrip(page)).toContainText(space.name);
      await expect(change).toBeVisible();
      const menu = page.getByRole('banner').getByRole('button', { name: 'Menú' });
      await menu.focus();
      await menu.press('Tab');
      await expect(change).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(selectorTitle(page)).toBeFocused();

      // Every space of the selector can be brought into the screen, and the way out.
      for (const control of [spaceEntry(page, FIRST_SPACE).getByRole('button'), page.getByRole('button', { name: 'Salir' })]) {
        await control.focus();
        await expect(control).toBeInViewport({ ratio: 0.9 });
      }
      await enterSpace(page, FIRST_SPACE);
    });
  }

  test('la consola tiene sus cuatro pantallas antes del contenido, y a 400 % se llega a cada control de ella y de sus diálogos', async ({ uid, newSpace, newSuperadmin, pageAs }) => {
    test.slow();
    const root = await newSuperadmin();
    const asRoot = await Api.loggedIn(root);
    const showcase = await makeConsoleShowcase(asRoot, uid, newSpace).finally(() => asRoot.dispose());
    const page = await pageAs(root, { viewport: ZOOMED_400, reducedMotion: 'reduce' });
    await watchConsole(page, showcase);

    for (const size of SHORT_SCREENS) {
      await page.setViewportSize(size);
      await openConsole(page, 'Espacios');
      // From the top of the page with the keyboard: the skip link, the way out of the console, the theme, "Salir", and the screens.
      const stops: string[] = [];
      for (let stop = 0; stop < 9; stop++) {
        await page.keyboard.press('Tab');
        stops.push(await page.evaluate(() => document.activeElement!.getAttribute('aria-label') ?? (document.activeElement as HTMLElement).innerText.trim()));
      }
      expect(stops.slice(0, 7)).toEqual(['Saltar al contenido', 'Elegir un espacio', 'Tema oscuro', 'Salir', 'Espacios', 'Usuarios', 'Asistentes']);
      // With how many alerts are new, when there are.
      expect(stops[7]).toMatch(/^(\d+\s+)?Auditoría/);
      await expect(page.locator('#space-name')).toBeFocused();
      await consoleLink(page, 'Usuarios').click();
      await expect(page).toHaveURL('/consola/usuarios');
    }

    await page.setViewportSize(ZOOMED_400);
    await walkConsole(page, showcase, async (screen) => {
      await settled(page);
      expect.soft(await layoutProblems(page), `${screen} a 400 %`).toEqual([]);
    });
  });

  test('a 400 % se llega a cada control de los roles del equipo, de lo que ve quien tiene uno y de las alertas', async ({ uid, newSpace, newUser, pageAs }) => {
    test.slow();
    const showcase = await makeRolesShowcase(uid, newSpace, newUser);
    const browse = async (user: TestUser): Promise<Page> => {
      const page = await pageAs(user, { viewport: ZOOMED_400, reducedMotion: 'reduce' });
      await trackApi(page);
      return page;
    };
    await walkRoles(showcase, browse, async (page, screen, { open, close } = {}) => {
      await settled(page);
      await open?.();
      expect.soft(await layoutProblems(page), `${screen} a 400 %`).toEqual([]);
      await close?.();
    });
  });

  test('en un teléfono de altura normal sigue la barra de pestañas, sin "Menú"', async ({ newUser, pageAs }) => {
    const page = await pageAs(await newUser(), { viewport: { width: 375, height: 812 } });
    await page.goto('/casos');
    await expect(page.getByRole('heading', { name: 'Casos de soporte' })).toBeVisible();

    await expect(page.getByRole('banner').getByRole('button', { name: 'Menú' })).toBeHidden();
    const tabs = page.getByRole('navigation', { name: 'Principal' });
    await expect(tabs.getByRole('link')).toHaveText(['Casos', 'Tablero', 'Dashboard', 'Configuración']);
    const box = (await tabs.boundingBox())!;
    expect(box.y + box.height).toBeCloseTo(812, 0);
  });

  /** Where the open list is, and whether it shows one option whole at the least. */
  function placeOf(page: Page): Promise<{ top: number; bottom: number; options: number; option: number }> {
    return page.locator(OPEN_LIST).evaluate((list) => {
      const options = list.querySelector<HTMLElement>('.ng-dropdown-panel-items')!;
      const box = options.getBoundingClientRect();
      const option = (list.querySelector<HTMLElement>('.ng-option-marked') ?? list.querySelector<HTMLElement>('.ng-option'))!;
      return { top: box.top, bottom: box.bottom, options: options.clientHeight, option: option.offsetHeight };
    });
  }

  /** Opens the list of a select with its arrow, the select brought to `at` of the screen first. */
  async function openAt(combobox: Locator, at: ScrollLogicalPosition): Promise<void> {
    const select = selectBox(combobox);
    await select.evaluate((element, block) => element.scrollIntoView({ block }), at);
    await settled(combobox.page());
    await select.locator('.ng-arrow-wrapper').click();
    await expect(combobox.page().locator(OPEN_LIST)).toBeVisible();
    await settled(combobox.page());
  }

  test('a 400 % la lista de cada select del panel del caso cabe entera en la pantalla', async ({ api, uid, newUser, pageAs }) => {
    test.slow();
    const [showcase, admin] = await Promise.all([makeShowcase(api, uid), newUser('ADMIN')]);
    const page = await pageAs(admin, { viewport: ZOOMED_400, reducedMotion: 'reduce' });
    await watchShowcase(page, showcase);
    const panel = await openFullCase(page, showcase);

    // The support types of the case: a select of several lines, higher than the room on either side of it.
    const types = (await selectBox(panel.getByRole('combobox', { name: 'Tipos de soporte' })).boundingBox())!;
    expect(types.height).toBeGreaterThan(ZOOMED_400.height / 2 - 40);

    for (const name of PANEL_SELECTS) {
      const combobox = panel.getByRole('combobox', { name, exact: true });
      for (const at of ['start', 'center', 'end'] as const) {
        await openAt(combobox, at);
        const place = await placeOf(page);
        const where = `la lista de ${name} (select al ${at === 'start' ? 'inicio' : at === 'center' ? 'centro' : 'final'} de la pantalla)`;
        expect(place.top, `${where} no pasa del borde de arriba`).toBeGreaterThanOrEqual(-0.5);
        expect(place.bottom, `${where} no pasa del borde de abajo`).toBeLessThanOrEqual(ZOOMED_400.height + 0.5);
        expect(place.options + 0.5, `${where} muestra una opción entera al menos`).toBeGreaterThanOrEqual(place.option);
        await closeSelect(combobox);
      }
    }
  });
});
