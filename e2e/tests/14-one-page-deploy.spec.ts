import { expect, perLayout, test } from './fixtures';
import { assertNoHorizontalOverflow, watch } from './support';

/**
 * The compact layout's own way to deploy: one box, one button, and the same
 * page becomes the deploy. Classic keeps the picker and the wizard, which
 * 02-first-deploy walks in both layouts.
 */
test('one page: an image name typed on the front page is deployed, watched and opened without leaving the page', async ({ page, layout }) => {
  expect(layout, 'this journey belongs to the desktop-compact project').toBe('compact');
  test.setTimeout(300_000);
  const w = watch(page);
  const name = perLayout(layout, 'one-page');
  await page.goto('/');
  await page.getByRole('textbox', { name: 'What do you want to deploy?' }).fill('traefik/whoami:v1.10.3');
  await page.getByRole('main').getByRole('button', { name: 'Deploy', exact: true }).click();
  await expect(page).toHaveURL(/\/new$/);

  const form = page.getByRole('form', { name: 'Deploy settings' });
  await expect(form.getByLabel('Port')).toHaveValue('80');
  await form.getByLabel('Name').fill(name);
  await form.getByLabel('Your own domain (optional)').fill(`${name}.example.test`);
  await assertNoHorizontalOverflow(page, 'the one-page deploy');
  await form.getByRole('button', { name: 'Deploy', exact: true }).click();

  await expect(page).toHaveURL(/service=\d+&deployment=\d+/);
  // The address holds the deploy: a reload comes back to it, not to an empty form.
  await page.reload();
  await expect(page.getByRole('heading', { level: 1, name: `${name} is live` })).toBeVisible({ timeout: 240_000 });
  await expect(page.getByRole('link', { name: new RegExp(`Open ${name}.example.test`) })).toHaveAttribute('href', new RegExp(`^https?://${name}\\.example\\.test$`));
  await assertNoHorizontalOverflow(page, 'the finished deploy');
  await page.getByRole('link', { name: 'Go to the service' }).click();
  await expect(page.getByRole('heading', { name })).toBeVisible();
  w.assertClean();
});
