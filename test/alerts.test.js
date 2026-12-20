const test = require('node:test');
const assert = require('node:assert/strict');

async function setup(enable = async () => true) {
  const { queueAlerts } = await import('../public/js/queue-alerts.mjs');
  const events = [];
  let permission = true;
  const page = queueAlerts({ enable, fire: (...args) => events.push(args.join(' ')) }, () => permission);
  return { events, enable: page.enable, revoke: () => { permission = false; },
    update: (status, peopleAhead = 0) => page.update({ status, peopleAhead, token: 12,
      counter: 'Desk 2', org: { name: 'Cafe' } }) };
}

test('permission alone never opts a page in and revocation silences it', async () => {
  const page = await setup();
  page.update('waiting');
  page.update('called');
  assert.equal(await page.enable(), true);
  page.revoke();
  page.update('called');
  assert.deepEqual(page.events, []);
});

test('blocked, unsupported or rejected permission leaves updates silent', async () => {
  for (const enable of [async () => false, async () => { throw new Error('unsupported'); }]) {
    const page = await setup(enable);
    assert.equal(await page.enable(), false);
    page.update('waiting');
    page.update('called');
    assert.deepEqual(page.events, []);
  }
});

test('next resets when position changes and called is a separate transition', async () => {
  const page = await setup();
  page.update('waiting');
  await page.enable();
  for (const count of [0, 0, 2, 0, 0]) page.update('waiting', count);
  for (const status of ['called', 'called', 'serving', 'cancelled', 'completed', 'no_show']) page.update(status);
  assert.equal(page.events.length, 3);
  assert.match(page.events[0], /you are next/);
  assert.equal(page.events[0], page.events[1]);
  assert.match(page.events[2], /called.*Desk 2/);
});
