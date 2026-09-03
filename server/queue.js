'use strict';

/**
 * Pure queue maths. Everything here works on plain objects so it can be
 * unit-tested without a database.
 *
 * A ticket looks like:
 *   { id, kind: 'walkin'|'appointment', priority: 0|1, status,
 *     created_at, scheduled_at, called_at, started_at, service_id }
 */

const MIN_DURATION = 1;
const MAX_DURATION = 8 * 60;

/** The instant a ticket is "due" — arrival time for walk-ins, slot time for appointments. */
function dueAt(ticket) {
  if (ticket.kind === 'appointment' && ticket.scheduled_at) return ticket.scheduled_at;
  return ticket.created_at;
}

/**
 * Queue order: urgent first, then by due time, then by ticket id so the order
 * is total and stable. A 15:00 appointment therefore sits behind the walk-ins
 * who arrived before 15:00 and ahead of everyone who walks in after it.
 */
function compareTickets(a, b) {
  const priority = (b.priority || 0) - (a.priority || 0);
  if (priority !== 0) return priority;
  const due = dueAt(a) - dueAt(b);
  if (due !== 0) return due;
  return a.id - b.id;
}

function orderWaiting(tickets) {
  return tickets.slice().sort(compareTickets);
}

function clampDuration(minutes, fallback) {
  const value = Number(minutes);
  if (!Number.isFinite(value) || value <= 0) return fallback;
  return Math.min(MAX_DURATION, Math.max(MIN_DURATION, value));
}

/**
 * Expected service time per service id, blending the configured duration with
 * how long recent visits actually took. `samples` is a map of
 * serviceId -> { avgMinutes, count }.
 */
function makeDurationLookup({ services, samples = new Map(), fallbackMinutes = 15 }) {
  const configured = new Map();
  for (const s of services) configured.set(s.id, clampDuration(s.duration_minutes, fallbackMinutes));
  return function durationFor(serviceId) {
    const base = configured.get(serviceId) ?? clampDuration(fallbackMinutes, 15);
    const sample = samples.get(serviceId);
    if (!sample || !sample.count) return base;
    // Trust measurements more as they accumulate, capped at 80% weight.
    const weight = Math.min(0.8, sample.count / 10);
    return clampDuration(base * (1 - weight) + sample.avgMinutes * weight, base);
  };
}

/**
 * Work out where every waiting ticket sits and when it is likely to start.
 *
 * Tickets already `called` or `serving` occupy a counter until their expected
 * finish; waiting tickets are then dealt onto whichever counter frees up first.
 */
function computeQueue({ now, waiting, inProgress = [], counterCount = 1, durationFor }) {
  const servers = Math.max(1, counterCount | 0);
  const freeAt = [];

  for (const ticket of inProgress) {
    const total = durationFor(ticket.service_id) * 60000;
    const startedAt = ticket.started_at || ticket.called_at || now;
    const elapsed = Math.max(0, now - startedAt);
    // Never promise the impossible: an overrunning visit still needs a minute.
    freeAt.push(Math.max(elapsed > total ? 60000 : 0, total - elapsed));
  }
  while (freeAt.length < servers) freeAt.push(0);

  const ordered = orderWaiting(waiting);
  const result = [];

  ordered.forEach((ticket, index) => {
    let slot = 0;
    for (let i = 1; i < freeAt.length; i++) if (freeAt[i] < freeAt[slot]) slot = i;

    const duration = durationFor(ticket.service_id) * 60000;
    let startOffset = freeAt[slot];
    if (ticket.kind === 'appointment' && ticket.scheduled_at) {
      // An appointment never starts before the slot the customer booked.
      startOffset = Math.max(startOffset, ticket.scheduled_at - now);
    }
    freeAt[slot] = startOffset + duration;

    result.push({
      ticket,
      position: index + 1,
      peopleAhead: index,
      startsInMs: Math.max(0, startOffset),
      estimatedStartAt: now + Math.max(0, startOffset),
      estimatedMinutes: Math.max(0, Math.round(startOffset / 60000)),
      estimatedDurationMinutes: Math.round(duration / 60000),
    });
  });

  return result;
}

/** Free appointment slots for a day, minus what is already booked. */
function availableSlots({ dayStartMinute, dayEndMinute, slotMinutes, durationMinutes, takenMinutes = [], capacity = 1, nowMinute = null }) {
  const step = Math.max(5, slotMinutes | 0);
  const length = Math.max(step, Math.ceil(durationMinutes / step) * step);
  const taken = new Map();
  for (const minute of takenMinutes) taken.set(minute, (taken.get(minute) || 0) + 1);

  const slots = [];
  for (let minute = dayStartMinute; minute + length <= dayEndMinute; minute += step) {
    if (nowMinute !== null && minute < nowMinute) continue;
    if ((taken.get(minute) || 0) >= Math.max(1, capacity)) continue;
    slots.push(minute);
  }
  return slots;
}

module.exports = {
  dueAt, compareTickets, orderWaiting, makeDurationLookup,
  computeQueue, availableSlots, clampDuration,
};
