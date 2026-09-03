'use strict';

const store = require('./db');
const { db } = store;
const queue = require('./queue');
const time = require('./time');
const events = require('./events');
const { HttpError } = require('./http');

const ACTIVE_STATUSES = ['waiting', 'called', 'serving'];
const TERMINAL = { done: 'done', cancelled: 'cancelled', no_show: 'no_show' };

/* ------------------------------------------------------------ presentation */

/** "Mitesh Jadav" -> "Mitesh J." — enough to recognise yourself on a wall display. */
function maskName(name) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return 'Guest';
  if (parts.length === 1) return parts[0];
  return `${parts[0]} ${parts[1][0].toUpperCase()}.`;
}

function publicOrg(org) {
  return {
    slug: org.slug,
    name: org.name,
    kind: org.kind,
    category: org.category,
    timezone: org.timezone,
    accepting: !!org.accepting,
    opensAt: time.minuteToHHMM(org.open_minute),
    closesAt: time.minuteToHHMM(org.close_minute),
    slotMinutes: org.slot_minutes,
  };
}

/* ----------------------------------------------------------------- reading */

/** Yesterday's leftovers should not sit in today's queue forever. */
function expireStale(org, now = Date.now()) {
  const today = time.localDate(now, org.timezone);
  const stale = db.prepare(
    `SELECT id FROM tickets
      WHERE org_id = ? AND status IN ('waiting','called','serving') AND service_date < ?`,
  ).all(org.id, today);
  if (stale.length === 0) return 0;
  const update = db.prepare("UPDATE tickets SET status = 'no_show', finished_at = ? WHERE id = ?");
  for (const row of stale) update.run(now, row.id);
  return stale.length;
}

/**
 * The single source of truth for "where is everyone right now".
 * Everything else in the app is a projection of this.
 */
function buildBoard(org, now = Date.now()) {
  expireStale(org, now);

  const today = time.localDate(now, org.timezone);
  const services = store.listServices(org.id);
  const counters = store.listCounters(org.id);
  const activeCounters = counters.filter((c) => c.active);

  const open = store.listOpenTickets(org.id);
  const waiting = open.filter((t) => t.status === 'waiting' && t.service_date <= today);
  const upcoming = open.filter((t) => t.status === 'waiting' && t.service_date > today);
  const inProgress = open.filter((t) => t.status === 'called' || t.status === 'serving');

  const durationFor = queue.makeDurationLookup({
    services,
    samples: store.recentDurationSamples(org.id),
    fallbackMinutes: org.slot_minutes,
  });

  const computed = queue.computeQueue({
    now,
    waiting,
    inProgress,
    counterCount: activeCounters.length,
    durationFor,
  });

  const byId = new Map();
  for (const entry of computed) byId.set(entry.ticket.id, entry);

  return {
    org, now, today, services, counters, activeCounters,
    waiting, upcoming, inProgress, computed, byId, durationFor,
    serviceName: (id) => services.find((s) => s.id === id)?.name || 'Visit',
    counterName: (id) => counters.find((c) => c.id === id)?.name || null,
  };
}

/** What anyone with the shop link may see: tokens, not phone numbers. */
function publicBoard(board) {
  const { org } = board;
  const waitTimes = board.computed.map((e) => e.estimatedMinutes);
  return {
    org: publicOrg(org),
    now: board.now,
    counters: {
      total: board.counters.length,
      open: board.activeCounters.length,
      names: board.activeCounters.map((c) => c.name),
    },
    services: board.services
      .filter((s) => s.active)
      .map((s) => ({ id: s.id, name: s.name, durationMinutes: s.duration_minutes })),
    nowServing: board.inProgress.map((t) => ({
      token: t.token_number,
      name: maskName(t.customer_name),
      status: t.status,
      counter: board.counterName(t.counter_id),
      service: board.serviceName(t.service_id),
    })),
    waiting: board.computed.map((entry) => ({
      token: entry.ticket.token_number,
      name: maskName(entry.ticket.customer_name),
      position: entry.position,
      kind: entry.ticket.kind,
      priority: entry.ticket.priority,
      service: board.serviceName(entry.ticket.service_id),
      estimatedMinutes: entry.estimatedMinutes,
      scheduledFor: entry.ticket.scheduled_at
        ? time.minuteToHHMM(time.localMinuteOfDay(entry.ticket.scheduled_at, org.timezone))
        : null,
    })),
    stats: {
      waitingCount: board.waiting.length,
      inProgressCount: board.inProgress.length,
      upcomingAppointments: board.upcoming.length,
      longestWaitMinutes: waitTimes.length ? Math.max(...waitTimes) : 0,
      nextFreeInMinutes: waitTimes.length ? Math.min(...waitTimes) : 0,
    },
  };
}

/** The customer's own view of their ticket — the reason this app exists. */
function ticketView(board, ticket) {
  const entry = board.byId.get(ticket.id);
  const { org } = board;
  const scheduled = ticket.scheduled_at;

  let peopleAhead = entry ? entry.peopleAhead : 0;
  let estimatedMinutes = entry ? entry.estimatedMinutes : 0;
  if (!entry && ticket.status === 'waiting' && ticket.service_date > board.today) {
    // A future-dated appointment: the wait is simply "until your slot".
    peopleAhead = 0;
    estimatedMinutes = Math.max(0, Math.round((scheduled - board.now) / 60000));
  }

  return {
    code: ticket.code,
    token: ticket.token_number,
    name: ticket.customer_name,
    phone: ticket.phone,
    notes: ticket.notes,
    kind: ticket.kind,
    priority: ticket.priority,
    status: ticket.status,
    service: board.serviceName(ticket.service_id),
    serviceId: ticket.service_id,
    counter: board.counterName(ticket.counter_id),
    serviceDate: ticket.service_date,
    scheduledAt: scheduled,
    scheduledFor: scheduled ? time.minuteToHHMM(time.localMinuteOfDay(scheduled, org.timezone)) : null,
    createdAt: ticket.created_at,
    calledAt: ticket.called_at,
    startedAt: ticket.started_at,
    finishedAt: ticket.finished_at,
    position: entry ? entry.position : null,
    peopleAhead,
    estimatedMinutes,
    estimatedStartAt: entry ? entry.estimatedStartAt : (scheduled || null),
    estimatedDurationMinutes: entry ? entry.estimatedDurationMinutes : null,
    org: publicOrg(org),
    countersOpen: board.activeCounters.length,
  };
}

/** Staff need the details customers do not: phone numbers, waits, controls. */
function staffBoard(board) {
  const rows = (tickets) => tickets.map((t) => {
    const entry = board.byId.get(t.id);
    return {
      id: t.id,
      code: t.code,
      token: t.token_number,
      name: t.customer_name,
      phone: t.phone,
      notes: t.notes,
      kind: t.kind,
      priority: t.priority,
      status: t.status,
      service: board.serviceName(t.service_id),
      serviceId: t.service_id,
      counterId: t.counter_id,
      counter: board.counterName(t.counter_id),
      scheduledAt: t.scheduled_at,
      scheduledFor: t.scheduled_at
        ? time.minuteToHHMM(time.localMinuteOfDay(t.scheduled_at, board.org.timezone))
        : null,
      serviceDate: t.service_date,
      createdAt: t.created_at,
      calledAt: t.called_at,
      startedAt: t.started_at,
      waitedMinutes: Math.max(0, Math.round((board.now - t.created_at) / 60000)),
      position: entry ? entry.position : null,
      estimatedMinutes: entry ? entry.estimatedMinutes : null,
    };
  });

  const finishedToday = db.prepare(
    `SELECT status, started_at, finished_at, created_at, called_at FROM tickets
      WHERE org_id = ? AND service_date = ? AND status IN ('done','cancelled','no_show')`,
  ).all(board.org.id, board.today);

  const served = finishedToday.filter((t) => t.status === 'done');
  const waitSamples = served
    .map((t) => ((t.started_at || t.called_at || t.finished_at) - t.created_at) / 60000)
    .filter((m) => m >= 0);

  return {
    org: { ...publicOrg(board.org), id: board.org.id },
    now: board.now,
    today: board.today,
    services: board.services,
    counters: board.counters,
    inProgress: rows(board.inProgress),
    waiting: rows(board.computed.map((e) => e.ticket)),
    upcoming: rows(board.upcoming),
    stats: {
      waiting: board.waiting.length,
      inProgress: board.inProgress.length,
      servedToday: served.length,
      cancelledToday: finishedToday.filter((t) => t.status === 'cancelled').length,
      noShowToday: finishedToday.filter((t) => t.status === 'no_show').length,
      averageWaitMinutes: waitSamples.length
        ? Math.round(waitSamples.reduce((a, b) => a + b, 0) / waitSamples.length)
        : null,
    },
  };
}

/* ----------------------------------------------------------------- writing */

function requireOrg(slug) {
  const org = store.getOrgBySlug(slug);
  if (!org) throw new HttpError(404, 'No such place');
  return org;
}

function cleanText(value, { max = 80, field = 'value', required = false } = {}) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!text) {
    if (required) throw new HttpError(400, `${field} is required`);
    return null;
  }
  return text.slice(0, max);
}

function cleanPhone(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  const digits = raw.replace(/[^\d+]/g, '');
  if (digits.replace(/\D/g, '').length < 6) throw new HttpError(400, 'That phone number looks incomplete');
  return digits.slice(0, 20);
}

function resolveService(org, serviceId) {
  const services = store.listServices(org.id, true);
  if (services.length === 0) throw new HttpError(409, 'This place has no services set up yet');
  if (serviceId == null || serviceId === '') return services[0];
  const service = services.find((s) => s.id === Number(serviceId));
  if (!service) throw new HttpError(400, 'Unknown service');
  return service;
}

/** Stops the same phone number holding three tokens at once. */
function assertNoDuplicate(org, phone, serviceDate) {
  if (!phone) return;
  const existing = db.prepare(
    `SELECT code FROM tickets
      WHERE org_id = ? AND phone = ? AND service_date = ? AND status IN ('waiting','called','serving')`,
  ).get(org.id, phone, serviceDate);
  if (existing) {
    throw new HttpError(409, 'That number is already in this queue', { code: existing.code });
  }
}

function insertTicket(org, data) {
  const code = store.uniqueTicketCode();
  const tokenNumber = store.nextTokenNumber(org.id, data.serviceDate);
  const now = Date.now();

  db.prepare(
    `INSERT INTO tickets
      (org_id, service_id, code, token_number, service_date, kind, priority,
       customer_name, phone, notes, status, scheduled_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'waiting', ?, ?)`,
  ).run(
    org.id, data.serviceId, code, tokenNumber, data.serviceDate, data.kind,
    data.priority ? 1 : 0, data.name, data.phone, data.notes,
    data.scheduledAt ?? null, now,
  );

  events.publish(org.slug, 'ticket-created');
  return store.getTicketByCode(code);
}

/** Walk in, get a token. */
function joinQueue(org, input) {
  if (!org.accepting) throw new HttpError(409, 'This place is not taking new tokens right now');
  const now = Date.now();
  const serviceDate = time.localDate(now, org.timezone);
  const service = resolveService(org, input.serviceId);
  const name = cleanText(input.name, { max: 60, field: 'Name', required: true });
  const phone = cleanPhone(input.phone);
  assertNoDuplicate(org, phone, serviceDate);

  return insertTicket(org, {
    serviceId: service.id,
    serviceDate,
    kind: 'walkin',
    priority: input.priority ? 1 : 0,
    name,
    phone,
    notes: cleanText(input.notes, { max: 240 }),
    scheduledAt: null,
  });
}

/** Book a slot for later — the same queue, entered at a chosen time. */
function bookAppointment(org, input) {
  if (!org.accepting) throw new HttpError(409, 'This place is not taking bookings right now');
  const now = Date.now();
  const service = resolveService(org, input.serviceId);
  const date = cleanText(input.date, { max: 10, field: 'Date', required: true });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new HttpError(400, 'Date must look like YYYY-MM-DD');

  const minute = time.hhmmToMinute(input.time);
  if (minute === null) throw new HttpError(400, 'Time must look like HH:MM');

  const scheduledAt = time.localToInstant(date, minute, org.timezone);
  if (scheduledAt < now - 60000) throw new HttpError(400, 'That time has already passed');

  const open = availabilityFor(org, date);
  if (!open.slots.includes(minute)) throw new HttpError(409, 'That slot is no longer free');

  const name = cleanText(input.name, { max: 60, field: 'Name', required: true });
  const phone = cleanPhone(input.phone);
  assertNoDuplicate(org, phone, date);

  return insertTicket(org, {
    serviceId: service.id,
    serviceDate: date,
    kind: 'appointment',
    priority: input.priority ? 1 : 0,
    name,
    phone,
    notes: cleanText(input.notes, { max: 240 }),
    scheduledAt,
  });
}

/** Which slots are still free on a given day. */
function availabilityFor(org, date, serviceId = null) {
  const service = serviceId ? resolveService(org, serviceId) : store.listServices(org.id, true)[0];
  const duration = service ? service.duration_minutes : org.slot_minutes;
  const counters = store.listCounters(org.id, true);

  const booked = db.prepare(
    `SELECT scheduled_at FROM tickets
      WHERE org_id = ? AND service_date = ? AND kind = 'appointment'
        AND status IN ('waiting','called','serving','done')`,
  ).all(org.id, date);

  const takenMinutes = booked
    .filter((row) => row.scheduled_at)
    .map((row) => time.localMinuteOfDay(row.scheduled_at, org.timezone));

  const now = Date.now();
  const isToday = time.localDate(now, org.timezone) === date;

  const slots = queue.availableSlots({
    dayStartMinute: org.open_minute,
    dayEndMinute: org.close_minute,
    slotMinutes: org.slot_minutes,
    durationMinutes: duration,
    takenMinutes,
    capacity: Math.max(1, counters.length),
    nowMinute: isToday ? time.localMinuteOfDay(now, org.timezone) : null,
  });

  return { date, service, slots, capacity: Math.max(1, counters.length) };
}

/* ------------------------------------------------------------ transitions */

function setStatus(org, ticket, status, patch = {}) {
  const fields = { status, ...patch };
  const columns = Object.keys(fields);
  db.prepare(
    `UPDATE tickets SET ${columns.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`,
  ).run(...columns.map((c) => fields[c]), ticket.id);
  events.publish(org.slug, `ticket-${status}`);
  return store.getTicketById(ticket.id);
}

/** The first working counter with nobody at it, so staff rarely have to choose. */
function freeCounterId(board, ignoreTicketId = null) {
  const busy = new Set(
    board.inProgress
      .filter((t) => t.id !== ignoreTicketId && t.counter_id)
      .map((t) => t.counter_id),
  );
  const free = board.activeCounters.find((counter) => !busy.has(counter.id));
  return free ? free.id : null;
}

function assignCounter(org, ticket, counterId) {
  if (counterId) return Number(counterId);
  if (ticket.counter_id) return ticket.counter_id;
  return freeCounterId(buildBoard(org), ticket.id);
}

/** Pull the next person in line onto a counter. */
function callNext(org, counterId = null) {
  const board = buildBoard(org);
  const next = board.computed[0];
  if (!next) throw new HttpError(409, 'Nobody is waiting');
  return setStatus(org, next.ticket, 'called', {
    called_at: Date.now(),
    counter_id: counterId ? Number(counterId) : (next.ticket.counter_id || freeCounterId(board)),
  });
}

function callTicket(org, ticket, counterId = null) {
  if (!ACTIVE_STATUSES.includes(ticket.status)) throw new HttpError(409, 'That ticket is already closed');
  return setStatus(org, ticket, 'called', {
    called_at: Date.now(),
    counter_id: assignCounter(org, ticket, counterId),
  });
}

function startService(org, ticket, counterId = null) {
  if (!ACTIVE_STATUSES.includes(ticket.status)) throw new HttpError(409, 'That ticket is already closed');
  const now = Date.now();
  return setStatus(org, ticket, 'serving', {
    started_at: now,
    called_at: ticket.called_at || now,
    counter_id: assignCounter(org, ticket, counterId),
  });
}

function finishTicket(org, ticket, outcome) {
  const status = TERMINAL[outcome];
  if (!status) throw new HttpError(400, 'Unknown outcome');
  if (!ACTIVE_STATUSES.includes(ticket.status)) throw new HttpError(409, 'That ticket is already closed');
  const now = Date.now();
  return setStatus(org, ticket, status, {
    finished_at: now,
    // A visit that was completed without ever being marked started still took time.
    started_at: status === 'done' ? (ticket.started_at || ticket.called_at || now) : ticket.started_at,
  });
}

/** Send someone back to the end of the line (late arrival, stepped out, recall). */
function requeue(org, ticket) {
  const now = Date.now();
  return setStatus(org, ticket, 'waiting', {
    created_at: now,
    scheduled_at: null,
    kind: 'walkin',
    called_at: null,
    started_at: null,
    finished_at: null,
    counter_id: null,
  });
}

/** The customer leaves — everyone behind them moves up. This is the whole point. */
function cancelByCustomer(org, ticket) {
  if (!ACTIVE_STATUSES.includes(ticket.status)) throw new HttpError(409, 'That ticket is already closed');
  return setStatus(org, ticket, 'cancelled', { finished_at: Date.now() });
}

module.exports = {
  ACTIVE_STATUSES, maskName, publicOrg,
  buildBoard, publicBoard, ticketView, staffBoard,
  requireOrg, cleanText, cleanPhone, resolveService,
  joinQueue, bookAppointment, availabilityFor,
  callNext, callTicket, startService, finishTicket, requeue, cancelByCustomer,
  expireStale,
};
