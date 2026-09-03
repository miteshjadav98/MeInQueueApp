'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'meinqueue-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.SESSION_SECRET = 'test-secret';

const server = require('../server/index');

let base;
test.before(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => {
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function call(method, url, { body, token } = {}) {
  const res = await fetch(base + url, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : {} };
}

const setup = {
  name: 'Test Barbers',
  category: 'shop',
  kind: 'hybrid',
  timezone: 'Asia/Kolkata',
  opensAt: '09:00',
  closesAt: '19:00',
  slotMinutes: 15,
  counterCount: 1,
  passcode: 'secret123',
  services: [{ name: 'Haircut', durationMinutes: 20 }],
};

let slug;
let token;

test('a place can be created and signed into', async () => {
  const created = await call('POST', '/api/orgs', { body: setup });
  assert.equal(created.status, 201);
  slug = created.body.org.slug;
  assert.equal(slug, 'test-barbers');

  const bad = await call('POST', '/api/staff/login', { body: { slug, passcode: 'wrong' } });
  assert.equal(bad.status, 401);

  const good = await call('POST', '/api/staff/login', { body: { slug, passcode: 'secret123' } });
  assert.equal(good.status, 200);
  token = good.body.token;
});

test('the staff console is closed to strangers', async () => {
  assert.equal((await call('GET', '/api/staff/board')).status, 401);
  assert.equal((await call('GET', '/api/staff/board', { token: 'nonsense' })).status, 401);
  assert.equal((await call('GET', '/api/staff/board', { token })).status, 200);
});

let first;
let second;
let third;

test('walk-ins get consecutive tokens and honest positions', async () => {
  first = (await call('POST', `/api/orgs/${slug}/join`, { body: { name: 'Asha Rao', phone: '9990000001' } })).body.ticket;
  second = (await call('POST', `/api/orgs/${slug}/join`, { body: { name: 'Bilal Khan', phone: '9990000002' } })).body.ticket;
  third = (await call('POST', `/api/orgs/${slug}/join`, { body: { name: 'Chen Wei', phone: '9990000003' } })).body.ticket;

  assert.deepEqual([first.token, second.token, third.token], [1, 2, 3]);
  assert.equal(third.position, 3);
  assert.equal(third.peopleAhead, 2);
  assert.equal(third.estimatedMinutes, 40); // two 20-minute haircuts on one chair
});

test('the same phone number cannot hold two tokens', async () => {
  const duplicate = await call('POST', `/api/orgs/${slug}/join`, { body: { name: 'Asha Rao', phone: '9990000001' } });
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.body.details.code, first.code);
});

test('the public board hides phone numbers and shortens names', async () => {
  const board = (await call('GET', `/api/orgs/${slug}`)).body;
  assert.equal(board.stats.waitingCount, 3);
  assert.equal(board.waiting[0].name, 'Asha R.');
  assert.equal(JSON.stringify(board).includes('9990000001'), false);
});

test('when someone leaves, the people behind move up', async () => {
  const cancelled = await call('POST', `/api/tickets/${second.code}/cancel`);
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.body.ticket.status, 'cancelled');

  const after = (await call('GET', `/api/tickets/${third.code}`)).body.ticket;
  assert.equal(after.position, 2);
  assert.equal(after.peopleAhead, 1);
  assert.equal(after.estimatedMinutes, 20);
});

test('calling the next customer clears them out of the waiting list', async () => {
  const called = await call('POST', '/api/staff/call-next', { token });
  assert.equal(called.status, 200);
  assert.equal(called.body.ticket.token, first.token);
  assert.equal(called.body.ticket.status, 'called');

  const board = (await call('GET', `/api/orgs/${slug}`)).body;
  assert.equal(board.stats.waitingCount, 1);
  assert.equal(board.nowServing[0].token, first.token);
});

test('a finished visit teaches the estimate how long the work really takes', async () => {
  const staffBoard = (await call('GET', '/api/staff/board', { token })).body;
  const ticketId = staffBoard.inProgress[0].id;
  assert.equal((await call('POST', `/api/staff/tickets/${ticketId}/start`, { token })).status, 200);
  assert.equal((await call('POST', `/api/staff/tickets/${ticketId}/done`, { token })).status, 200);

  const after = (await call('GET', '/api/staff/board', { token })).body;
  assert.equal(after.stats.servedToday, 1);
  assert.equal(after.stats.waiting, 1);
});

test('a booked slot cannot be double-sold and cannot sit in the past', async () => {
  const availability = (await call('GET', `/api/orgs/${slug}/availability?date=2999-01-01`)).body;
  assert.ok(availability.slots.length > 0);
  const slot = availability.slots[0].label;

  const booked = await call('POST', `/api/orgs/${slug}/appointments`, {
    body: { name: 'Dev Patel', phone: '9990000004', date: '2999-01-01', time: slot },
  });
  assert.equal(booked.status, 201);
  assert.equal(booked.body.ticket.kind, 'appointment');
  assert.equal(booked.body.ticket.scheduledFor, slot);

  const again = await call('POST', `/api/orgs/${slug}/appointments`, {
    body: { name: 'Eve Adams', phone: '9990000005', date: '2999-01-01', time: slot },
  });
  assert.equal(again.status, 409); // one chair, one booking

  const past = await call('POST', `/api/orgs/${slug}/appointments`, {
    body: { name: 'Eve Adams', phone: '9990000005', date: '2000-01-01', time: '10:00' },
  });
  assert.equal(past.status, 400);
});

test('a future booking waits for its day instead of crowding today', async () => {
  const board = (await call('GET', `/api/orgs/${slug}`)).body;
  assert.equal(board.stats.waitingCount, 1);
  assert.equal(board.stats.upcomingAppointments, 1);
});

test('a paused place stops handing out tokens', async () => {
  assert.equal((await call('PATCH', '/api/staff/org', { token, body: { accepting: false } })).status, 200);
  const refused = await call('POST', `/api/orgs/${slug}/join`, { body: { name: 'Late Comer' } });
  assert.equal(refused.status, 409);
  await call('PATCH', '/api/staff/org', { token, body: { accepting: true } });
});

test('bad input is refused politely', async () => {
  assert.equal((await call('POST', `/api/orgs/${slug}/join`, { body: { name: '  ' } })).status, 400);
  assert.equal((await call('POST', `/api/orgs/${slug}/join`, { body: { name: 'X', phone: '12' } })).status, 400);
  assert.equal((await call('GET', '/api/orgs/does-not-exist')).status, 404);
  assert.equal((await call('GET', '/api/tickets/AAAAAAAA')).status, 404);
  assert.equal((await call('POST', '/api/orgs', { body: { name: 'No Passcode' } })).status, 400);
});

test('static pages and pretty URLs are served', async () => {
  for (const url of ['/', '/new', '/staff', `/join/${slug}`, `/book/${slug}`, `/display/${slug}`, '/t/ABCD1234']) {
    const res = await fetch(base + url);
    assert.equal(res.status, 200, `${url} should render`);
    assert.match(res.headers.get('content-type'), /text\/html/);
  }
  const escape = await fetch(`${base}/../server/db.js`);
  assert.equal(escape.status, 404, 'server files must never be reachable');
  assert.equal((await escape.text()).includes('DatabaseSync'), false);
});
