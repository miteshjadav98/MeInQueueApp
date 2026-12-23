'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { chromium } = require('playwright-core');

test('keyboard copy, permission fallback and cancellation in Chrome', { timeout: 45000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-browser-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  process.env.DB_PATH = path.join(dir, 'queue.db');
  process.env.SESSION_SECRET = 'browser-test';
  const server = require('../server/index');
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const origin = 'http://127.0.0.1:' + server.address().port;
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const context = await browser.newContext({ baseURL: origin });
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  const created = await context.request.post('/api/orgs', { data: {
    name: 'Demo Shop', category: 'shop', kind: 'hybrid', timezone: 'Asia/Kolkata',
    opensAt: '09:00', closesAt: '19:00', slotMinutes: 15, counterCount: 1,
    passcode: 'demo1234', services: [{ name: 'Cut', durationMinutes: 20 }],
  } });
  assert.equal(created.status(), 201);
  const joined = await context.request.post('/api/orgs/demo-shop/join', { data: { name: 'Test Customer' } });
  const { ticket } = await joined.json();
  await t.test('home lookup accepts pasted links, plain slugs and ticket codes', async () => {
    for (const value of [
      origin + '/join/demo-shop/', origin + '/join/demo-shop///', 'demo-shop',
      origin + '/join/demo-shop/?from=share/invite',
      origin + '/join/demo-shop#details/map',
    ]) {
      await page.goto('/');
      await page.fill('#code', value);
      await page.press('#code', 'Enter');
      await page.waitForURL('/join/demo-shop', { waitUntil: 'domcontentloaded' });
    }
    await page.goto('/');
    const lookup = page.getByRole('textbox', { name: 'Token code or place link' });
    const alert = page.getByRole('alert').filter({ has: page.locator('#find-error') });
    assert.equal(await alert.count(), 1, 'Alert is present before a failed lookup');
    const cdp = await context.newCDPSession(page);
    const lookupAX = async () => {
      const { nodes } = await cdp.send('Accessibility.getFullAXTree');
      return nodes.find(node => node.role.value === 'textbox' && node.name?.value === 'Token code or place link');
    };
    await page.fill('#code', 'missing-place/');
    await page.press('#code', 'Enter');
    await page.locator('#find-error').waitFor({ state: 'visible' });
    const error = page.locator('#find-error');
    const message = await error.textContent();
    assert.match(message, /No token or place matched/);
    assert.equal(await alert.textContent(), message);
    assert.equal((await lookupAX()).description?.value, message);
    assert.equal(await lookup.getAttribute('aria-invalid'), 'true');
    const lookups = [];
    const track = req => {
      if (/\/api\/(orgs|tickets)\//.test(req.url())) lookups.push(req.url());
    };
    page.on('request', track);
    await page.fill('#code', 'still-missing');
    assert.equal(await error.isVisible(), false);
    assert.equal(await error.textContent(), '');
    assert.equal(await lookup.getAttribute('aria-invalid'), null);
    assert.equal((await lookupAX()).description?.value || '', '');
    assert.deepEqual(lookups, []);
    page.off('request', track);
    await page.press('#code', 'Enter');
    await error.waitFor({ state: 'visible' });

    assert.equal((await lookupAX()).description?.value, message);
    await cdp.detach();

    // Complete an obsolete lookup only after the customer edits the field.
    for (const [value, path] of [['slow-place', '/api/orgs/slow-place'], ['ABCD1234', '/api/tickets/ABCD1234']]) {
      for (const status of [404, 200]) {
        const pending = Promise.withResolvers();
        await page.route('**' + path, pending.resolve, { times: 1 });
        await page.fill('#code', value);
        await page.press('#code', 'Enter');
        const route = await pending.promise;
        await page.fill('#code', 'new-place');
        page.on('request', track);
        const finished = page.waitForEvent('requestfinished', req => req.url().endsWith(path));
        await route.fulfill({ status, json: {} });
        await finished;
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        page.off('request', track);
        assert.deepEqual(lookups, [], 'An obsolete ticket failure must not start a place lookup');
        assert.equal(await error.isVisible(), false);
        assert.equal(await lookup.getAttribute('aria-invalid'), null);
        assert.equal(await page.inputValue('#code'), 'new-place');
      }
    }
    await page.fill('#code', ticket.code);
    await page.press('#code', 'Enter');
    await page.waitForURL('/t/' + ticket.code, { waitUntil: 'domcontentloaded' });
  });
  await page.goto('/t/' + ticket.code, { waitUntil: 'domcontentloaded' });
  const button = page.getByRole('button', { name: 'Copy code' });
  await page.locator('#cancel').focus();
  await page.keyboard.press('Tab');
  const focused = () => button.evaluate(el => el === document.activeElement);
  assert.ok(await focused(), 'Tab reaches Copy code');
  await page.keyboard.press('Enter');
  await page.getByText('Code copied.', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), ticket.code);

  assert.ok(await focused(), 'Copy keeps keyboard focus');
  const session = await context.newCDPSession(page);
  await session.send('Browser.setPermission', {
    permission: { name: 'clipboard-write', allowWithoutGesture: false },
    setting: 'denied', origin, browserContextId: (await session.send('Target.getTargetInfo')).targetInfo.browserContextId,
  });
  await page.keyboard.press('Space');
  await page.getByText(/copy it manually/).waitFor();
  assert.equal(await page.locator('#code-text').innerText(), ticket.code);
  assert.equal(await page.evaluate(() => window.getSelection().toString()), ticket.code);
  assert.ok(await focused(), 'Manual copying keeps keyboard focus');
  page.once('dialog', dialog => dialog.accept());
  await page.locator('#cancel').click();
  await page.getByText('Cancelled', { exact: true }).waitFor();
});
