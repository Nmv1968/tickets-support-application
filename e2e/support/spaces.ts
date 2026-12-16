import { expect } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import type { Space } from './api';

// The screens of an installation of several teams: where a person chooses the space, and what tells
// them which one they are in (docs/multi-tenant.md, phase 2 and Q16).

/** The title of the selector, which takes the focus as the page comes. */
export const selectorTitle = (page: Page): Locator => page.getByRole('heading', { name: 'Elige un espacio' });

/** The entry of a space in the selector, with what it says of it. */
export const spaceEntry = (page: Page, space: Space): Locator => page.getByRole('list', { name: 'Espacios' }).getByRole('listitem').filter({ hasText: space.name });

/** The strip over the screens that says which space they are of: to a superadmin always, to a member where there is no side menu. */
export const spaceStrip = (page: Page): Locator => page.getByRole('region', { name: 'Espacio', exact: true });

/** Presses a space of the selector and waits for its list of cases. */
export async function enterSpace(page: Page, space: Space): Promise<void> {
  await spaceEntry(page, space).getByRole('button').click();
  await expect(page).toHaveURL(`/o/${space.slug}/casos`);
  await expect(page.getByRole('heading', { name: 'Casos de soporte' })).toBeVisible();
}
