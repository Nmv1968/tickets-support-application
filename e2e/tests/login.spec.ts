import { FIRST_SPACE } from '../support/accounts';
import { expect, test } from '../support/fixtures';
import { announced } from '../support/ui';

// Starts with no session: this is the test of the login screen itself. The installation has several
// spaces here, so the addresses name one; with a single one they do not (support/single-space.ts).
test.use({ storageState: { cookies: [], origins: [] } });

test('ingresa por la pantalla de login y rechaza una contraseña incorrecta', async ({ page, newUser }) => {
  const user = await newUser();

  await page.goto('/');
  await expect(page).toHaveURL(/\/login$/);

  await page.getByLabel('Usuario').fill(user.username);
  await page.getByLabel('Contraseña', { exact: true }).fill(`${user.password}-mal`);
  await page.getByRole('button', { name: 'Ingresar', exact: true }).click();
  await expect(page.locator('#login-error')).toHaveText('Usuario o contraseña incorrectos');
  // Said at once to a screen reader, as it comes.
  await expect(announced(page, 'assertive')).toHaveText('Usuario o contraseña incorrectos');
  await expect(page).toHaveURL(/\/login$/);

  await page.getByLabel('Contraseña', { exact: true }).fill(user.password);
  await page.getByRole('button', { name: 'Ingresar', exact: true }).click();

  // In the only space the user is in, with nothing to choose and no other one to go to.
  await expect(page).toHaveURL(`/o/${FIRST_SPACE.slug}/casos`);
  await expect(page.getByRole('heading', { name: 'Casos de soporte' })).toBeVisible();
  await expect(page.getByText(user.name, { exact: true })).toBeVisible();
  await expect(page.locator('[data-space]')).toHaveText(FIRST_SPACE.name);
  await expect(page.getByRole('link', { name: 'Cambiar de espacio' })).toHaveCount(0);

  // The session survives a reload, as the browser keeps it.
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Casos de soporte' })).toBeVisible();

  // An address from before there were several goes on to the space, with the rest of it as it was.
  await page.goto('/dashboard?archivados=1');
  await expect(page).toHaveURL(`/o/${FIRST_SPACE.slug}/dashboard?archivados=1`);
  await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible();
});
