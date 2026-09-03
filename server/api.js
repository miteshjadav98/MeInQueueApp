'use strict';

const store = require('./db');
const { db } = store;
const svc = require('./service');
const auth = require('./auth');
const events = require('./events');
const time = require('./time');
const { HttpError, createRouter, sendJson, readJson, createRateLimiter } = require('./http');

const router = createRouter();

const joinLimiter = createRateLimiter({ windowMs: 60000, max: 12 });
const loginLimiter = createRateLimiter({ windowMs: 60000, max: 10 });
const createLimiter = createRateLimiter({ windowMs: 60 * 60000, max: 20 });

function clientKey(req) {
  return req.socket.remoteAddress || 'unknown';
}

function requireStaff(req) {
  const session = auth.sessionFrom(req);
  if (!session || !session.orgId) throw new HttpError(401, 'Please sign in again');
  const org = store.getOrgById(session.orgId);
  if (!org) throw new HttpError(401, 'That place no longer exists');
  return org;
}

function boardOf(org) {
  return svc.buildBoard(org);
}

/* ------------------------------------------------------------- discovery */

router.get('/api/orgs', (req, res) => {
  sendJson(res, 200, { orgs: store.listOrgs() });
});

router.post('/api/orgs', async (req, res) => {
  if (!createLimiter(clientKey(req))) throw new HttpError(429, 'Too many places created from here. Try again later.');
  const body = await readJson(req);

  const name = svc.cleanText(body.name, { max: 60, field: 'Name', required: true });
  const passcode = String(body.passcode ?? '').trim();
  if (passcode.length < 4) throw new HttpError(400, 'Staff passcode must be at least 4 characters');

  const kind = ['walkin', 'appointment', 'hybrid'].includes(body.kind) ? body.kind : 'hybrid';
  const category = ['shop', 'clinic', 'other'].includes(body.category) ? body.category : 'shop';
  const timezone = time.isValidTimezone(body.timezone) ? body.timezone : 'UTC';

  const openMinute = time.hhmmToMinute(body.opensAt) ?? 9 * 60;
  const closeMinute = time.hhmmToMinute(body.closesAt) ?? 19 * 60;
  if (closeMinute <= openMinute) throw new HttpError(400, 'Closing time must be after opening time');

  const slotMinutes = Math.min(120, Math.max(5, Number(body.slotMinutes) || 15));
  const slug = store.uniqueSlug(body.slug || name);
  const now = Date.now();

  db.prepare(
    `INSERT INTO orgs (slug, name, kind, category, timezone, open_minute, close_minute, slot_minutes, passcode_hash, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(slug, name, kind, category, timezone, openMinute, closeMinute, slotMinutes, store.hashPasscode(passcode), now);

  const org = store.getOrgBySlug(slug);

  const services = Array.isArray(body.services) && body.services.length
    ? body.services
    : [{ name: category === 'clinic' ? 'Consultation' : 'Standard service', durationMinutes: slotMinutes }];
  const insertService = db.prepare(
    'INSERT INTO services (org_id, name, duration_minutes, sort_order) VALUES (?, ?, ?, ?)',
  );
  services.slice(0, 20).forEach((service, index) => {
    const serviceName = svc.cleanText(service.name, { max: 50 }) || `Service ${index + 1}`;
    const duration = Math.min(480, Math.max(5, Number(service.durationMinutes) || slotMinutes));
    insertService.run(org.id, serviceName, duration, index);
  });

  const counterNames = Array.isArray(body.counters) && body.counters.length
    ? body.counters.slice(0, 20).map((c, i) => svc.cleanText(typeof c === 'string' ? c : c.name, { max: 40 }) || `Counter ${i + 1}`)
    : Array.from({ length: Math.min(20, Math.max(1, Number(body.counterCount) || 1)) },
      (_, i) => (category === 'clinic' ? `Doctor ${i + 1}` : `Chair ${i + 1}`));
  const insertCounter = db.prepare('INSERT INTO counters (org_id, name) VALUES (?, ?)');
  for (const counterName of counterNames) insertCounter.run(org.id, counterName);

  sendJson(res, 201, {
    org: svc.publicOrg(org),
    token: auth.sign({ orgId: org.id, slug: org.slug, name: org.name }),
    links: {
      join: `/join/${org.slug}`,
      book: `/book/${org.slug}`,
      display: `/display/${org.slug}`,
      staff: '/staff',
    },
  });
});

router.get('/api/orgs/:slug', (req, res, params) => {
  const org = svc.requireOrg(params.slug);
  sendJson(res, 200, svc.publicBoard(boardOf(org)));
});

router.get('/api/orgs/:slug/availability', (req, res, params, url) => {
  const org = svc.requireOrg(params.slug);
  const date = url.searchParams.get('date') || time.localDate(Date.now(), org.timezone);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new HttpError(400, 'Date must look like YYYY-MM-DD');
  const serviceId = url.searchParams.get('serviceId');
  const availability = svc.availabilityFor(org, date, serviceId);
  sendJson(res, 200, {
    date,
    service: availability.service
      ? { id: availability.service.id, name: availability.service.name, durationMinutes: availability.service.duration_minutes }
      : null,
    capacity: availability.capacity,
    slots: availability.slots.map((minute) => ({ minute, label: time.minuteToHHMM(minute) })),
  });
});

router.post('/api/orgs/:slug/join', async (req, res, params) => {
  if (!joinLimiter(clientKey(req))) throw new HttpError(429, 'Too many requests — slow down a moment.');
  const org = svc.requireOrg(params.slug);
  const ticket = svc.joinQueue(org, await readJson(req));
  sendJson(res, 201, { ticket: svc.ticketView(boardOf(org), ticket) });
});

router.post('/api/orgs/:slug/appointments', async (req, res, params) => {
  if (!joinLimiter(clientKey(req))) throw new HttpError(429, 'Too many requests — slow down a moment.');
  const org = svc.requireOrg(params.slug);
  const ticket = svc.bookAppointment(org, await readJson(req));
  sendJson(res, 201, { ticket: svc.ticketView(boardOf(org), ticket) });
});

router.get('/api/orgs/:slug/stream', (req, res, params) => {
  const org = svc.requireOrg(params.slug);
  events.subscribe(org.slug, res);
});

/* ---------------------------------------------------------------- tickets */

router.get('/api/tickets/:code', (req, res, params) => {
  const ticket = store.getTicketByCode(params.code.toUpperCase());
  if (!ticket) throw new HttpError(404, 'We could not find that token');
  const org = store.getOrgById(ticket.org_id);
  const board = boardOf(org);
  sendJson(res, 200, { ticket: svc.ticketView(board, store.getTicketById(ticket.id)) });
});

router.post('/api/tickets/:code/cancel', (req, res, params) => {
  const ticket = store.getTicketByCode(params.code.toUpperCase());
  if (!ticket) throw new HttpError(404, 'We could not find that token');
  const org = store.getOrgById(ticket.org_id);
  const updated = svc.cancelByCustomer(org, ticket);
  sendJson(res, 200, { ticket: svc.ticketView(boardOf(org), updated) });
});

/* ------------------------------------------------------------------ staff */

router.post('/api/staff/login', async (req, res) => {
  if (!loginLimiter(clientKey(req))) throw new HttpError(429, 'Too many sign-in attempts. Wait a minute.');
  const body = await readJson(req);
  const org = store.getOrgBySlug(String(body.slug || '').trim().toLowerCase());
  if (!org || !store.verifyPasscode(String(body.passcode || ''), org.passcode_hash)) {
    throw new HttpError(401, 'Wrong place or passcode');
  }
  sendJson(res, 200, {
    org: svc.publicOrg(org),
    token: auth.sign({ orgId: org.id, slug: org.slug, name: org.name }),
  });
});

router.get('/api/staff/board', (req, res) => {
  const org = requireStaff(req);
  sendJson(res, 200, svc.staffBoard(boardOf(org)));
});

router.post('/api/staff/call-next', async (req, res) => {
  const org = requireStaff(req);
  const body = await readJson(req);
  const ticket = svc.callNext(org, body.counterId ? Number(body.counterId) : null);
  sendJson(res, 200, { ticket: svc.ticketView(boardOf(org), ticket) });
});

router.post('/api/staff/tickets', async (req, res) => {
  const org = requireStaff(req);
  const body = await readJson(req);
  const ticket = body.date && body.time ? svc.bookAppointment(org, body) : svc.joinQueue(org, body);
  sendJson(res, 201, { ticket: svc.ticketView(boardOf(org), ticket) });
});

const TICKET_ACTIONS = {
  call: (org, ticket, body) => svc.callTicket(org, ticket, body.counterId ? Number(body.counterId) : null),
  start: (org, ticket, body) => svc.startService(org, ticket, body.counterId ? Number(body.counterId) : null),
  done: (org, ticket) => svc.finishTicket(org, ticket, 'done'),
  no_show: (org, ticket) => svc.finishTicket(org, ticket, 'no_show'),
  cancel: (org, ticket) => svc.finishTicket(org, ticket, 'cancelled'),
  requeue: (org, ticket) => svc.requeue(org, ticket),
};

router.post('/api/staff/tickets/:id/:action', async (req, res, params) => {
  const org = requireStaff(req);
  const handler = TICKET_ACTIONS[params.action];
  if (!handler) throw new HttpError(404, 'Unknown action');
  const ticket = store.getTicketById(Number(params.id));
  if (!ticket || ticket.org_id !== org.id) throw new HttpError(404, 'Unknown ticket');
  const updated = handler(org, ticket, await readJson(req));
  sendJson(res, 200, { ticket: svc.ticketView(boardOf(org), updated) });
});

router.patch('/api/staff/org', async (req, res) => {
  const org = requireStaff(req);
  const body = await readJson(req);
  const patch = {};

  if (body.name !== undefined) patch.name = svc.cleanText(body.name, { max: 60, field: 'Name', required: true });
  if (body.kind !== undefined && ['walkin', 'appointment', 'hybrid'].includes(body.kind)) patch.kind = body.kind;
  if (body.accepting !== undefined) patch.accepting = body.accepting ? 1 : 0;
  if (body.timezone !== undefined && time.isValidTimezone(body.timezone)) patch.timezone = body.timezone;
  if (body.slotMinutes !== undefined) patch.slot_minutes = Math.min(120, Math.max(5, Number(body.slotMinutes) || 15));
  if (body.opensAt !== undefined) {
    const minute = time.hhmmToMinute(body.opensAt);
    if (minute === null) throw new HttpError(400, 'Opening time must look like HH:MM');
    patch.open_minute = minute;
  }
  if (body.closesAt !== undefined) {
    const minute = time.hhmmToMinute(body.closesAt);
    if (minute === null) throw new HttpError(400, 'Closing time must look like HH:MM');
    patch.close_minute = minute;
  }

  const columns = Object.keys(patch);
  if (columns.length) {
    const open = patch.open_minute ?? org.open_minute;
    const close = patch.close_minute ?? org.close_minute;
    if (close <= open) throw new HttpError(400, 'Closing time must be after opening time');
    db.prepare(`UPDATE orgs SET ${columns.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`)
      .run(...columns.map((c) => patch[c]), org.id);
    events.publish(org.slug, 'org-updated');
  }
  sendJson(res, 200, { org: svc.publicOrg(store.getOrgById(org.id)) });
});

router.post('/api/staff/services', async (req, res) => {
  const org = requireStaff(req);
  const body = await readJson(req);
  const name = svc.cleanText(body.name, { max: 50, field: 'Service name', required: true });
  const duration = Math.min(480, Math.max(5, Number(body.durationMinutes) || org.slot_minutes));
  const order = store.listServices(org.id).length;
  db.prepare('INSERT INTO services (org_id, name, duration_minutes, sort_order) VALUES (?, ?, ?, ?)')
    .run(org.id, name, duration, order);
  events.publish(org.slug, 'services-updated');
  sendJson(res, 201, { services: store.listServices(org.id) });
});

router.patch('/api/staff/services/:id', async (req, res, params) => {
  const org = requireStaff(req);
  const body = await readJson(req);
  const service = store.listServices(org.id).find((s) => s.id === Number(params.id));
  if (!service) throw new HttpError(404, 'Unknown service');
  const name = body.name !== undefined ? svc.cleanText(body.name, { max: 50, field: 'Service name', required: true }) : service.name;
  const duration = body.durationMinutes !== undefined
    ? Math.min(480, Math.max(5, Number(body.durationMinutes) || service.duration_minutes))
    : service.duration_minutes;
  const active = body.active !== undefined ? (body.active ? 1 : 0) : service.active;
  db.prepare('UPDATE services SET name = ?, duration_minutes = ?, active = ? WHERE id = ?')
    .run(name, duration, active, service.id);
  events.publish(org.slug, 'services-updated');
  sendJson(res, 200, { services: store.listServices(org.id) });
});

router.post('/api/staff/counters', async (req, res) => {
  const org = requireStaff(req);
  const body = await readJson(req);
  const name = svc.cleanText(body.name, { max: 40, field: 'Counter name', required: true });
  db.prepare('INSERT INTO counters (org_id, name) VALUES (?, ?)').run(org.id, name);
  events.publish(org.slug, 'counters-updated');
  sendJson(res, 201, { counters: store.listCounters(org.id) });
});

router.patch('/api/staff/counters/:id', async (req, res, params) => {
  const org = requireStaff(req);
  const body = await readJson(req);
  const counter = store.listCounters(org.id).find((c) => c.id === Number(params.id));
  if (!counter) throw new HttpError(404, 'Unknown counter');
  const name = body.name !== undefined ? svc.cleanText(body.name, { max: 40, field: 'Counter name', required: true }) : counter.name;
  const active = body.active !== undefined ? (body.active ? 1 : 0) : counter.active;
  db.prepare('UPDATE counters SET name = ?, active = ? WHERE id = ?').run(name, active, counter.id);
  events.publish(org.slug, 'counters-updated');
  sendJson(res, 200, { counters: store.listCounters(org.id) });
});

module.exports = router;
