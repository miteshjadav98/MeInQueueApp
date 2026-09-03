'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const queue = require('../server/queue');

const MIN = 60000;
const durationFor = () => 20; // every service takes 20 minutes

function walkin(id, createdMinutesAgo, now) {
  return { id, kind: 'walkin', priority: 0, created_at: now - createdMinutesAgo * MIN, service_id: 1 };
}

function appointment(id, scheduledInMinutes, now) {
  return {
    id, kind: 'appointment', priority: 0, service_id: 1,
    created_at: now - 24 * 60 * MIN,
    scheduled_at: now + scheduledInMinutes * MIN,
  };
}

test('walk-ins are served in arrival order', () => {
  const now = Date.now();
  const ordered = queue.orderWaiting([walkin(2, 5, now), walkin(1, 30, now), walkin(3, 1, now)]);
  assert.deepEqual(ordered.map((t) => t.id), [1, 2, 3]);
});

test('urgent tickets jump the whole queue', () => {
  const now = Date.now();
  const urgent = { ...walkin(9, 0, now), priority: 1 };
  const ordered = queue.orderWaiting([walkin(1, 30, now), urgent, walkin(2, 10, now)]);
  assert.equal(ordered[0].id, 9);
});

test('an appointment sits between the walk-ins due before and after it', () => {
  const now = Date.now();
  const ordered = queue.orderWaiting([
    walkin(1, 10, now),          // arrived 10 min ago
    appointment(2, 30, now),     // due in 30 min
    walkin(3, 0, now),           // arrived just now
  ]);
  assert.deepEqual(ordered.map((t) => t.id), [1, 3, 2]);
});

test('positions and waits follow one another down a single-counter queue', () => {
  const now = Date.now();
  const waiting = [walkin(1, 10, now), walkin(2, 5, now), walkin(3, 1, now)];
  const result = queue.computeQueue({ now, waiting, inProgress: [], counterCount: 1, durationFor });

  assert.deepEqual(result.map((r) => r.position), [1, 2, 3]);
  assert.deepEqual(result.map((r) => r.estimatedMinutes), [0, 20, 40]);
});

test('two counters halve the queue', () => {
  const now = Date.now();
  const waiting = [walkin(1, 10, now), walkin(2, 5, now), walkin(3, 1, now), walkin(4, 0, now)];
  const result = queue.computeQueue({ now, waiting, inProgress: [], counterCount: 2, durationFor });
  assert.deepEqual(result.map((r) => r.estimatedMinutes), [0, 0, 20, 20]);
});

test('someone already in the chair delays only their own counter', () => {
  const now = Date.now();
  const inProgress = [{ id: 100, service_id: 1, started_at: now - 5 * MIN, status: 'serving' }];
  const waiting = [walkin(1, 10, now), walkin(2, 5, now)];
  const result = queue.computeQueue({ now, waiting, inProgress, counterCount: 2, durationFor });

  assert.equal(result[0].estimatedMinutes, 0);  // the free counter takes them at once
  assert.equal(result[1].estimatedMinutes, 15); // 20 minutes minus the 5 already spent
});

test('when someone leaves, everyone behind them moves up', () => {
  const now = Date.now();
  const waiting = [walkin(1, 10, now), walkin(2, 5, now), walkin(3, 1, now)];
  const before = queue.computeQueue({ now, waiting, counterCount: 1, durationFor });
  const after = queue.computeQueue({ now, waiting: waiting.filter((t) => t.id !== 2), counterCount: 1, durationFor });

  const third = (result) => result.find((r) => r.ticket.id === 3);
  assert.equal(third(before).position, 3);
  assert.equal(third(before).estimatedMinutes, 40);
  assert.equal(third(after).position, 2);
  assert.equal(third(after).estimatedMinutes, 20);
});

test('an appointment is never promised earlier than the slot that was booked', () => {
  const now = Date.now();
  const result = queue.computeQueue({
    now, waiting: [appointment(1, 45, now)], counterCount: 3, durationFor,
  });
  assert.equal(result[0].estimatedMinutes, 45);
});

test('an overrunning visit still leaves a minute on the clock', () => {
  const now = Date.now();
  const inProgress = [{ id: 100, service_id: 1, started_at: now - 90 * MIN, status: 'serving' }];
  const result = queue.computeQueue({
    now, waiting: [walkin(1, 5, now)], inProgress, counterCount: 1, durationFor,
  });
  assert.equal(result[0].estimatedMinutes, 1);
});

test('measured durations pull the estimate away from the configured one', () => {
  const services = [{ id: 1, duration_minutes: 20 }];
  const optimistic = queue.makeDurationLookup({ services });
  assert.equal(optimistic(1), 20);

  const measured = queue.makeDurationLookup({
    services,
    samples: new Map([[1, { avgMinutes: 30, count: 20 }]]),
  });
  // 80% weight on twenty real measurements of 30 minutes.
  assert.equal(Math.round(measured(1)), 28);
});

test('free slots skip what is already booked and what has passed', () => {
  const slots = queue.availableSlots({
    dayStartMinute: 9 * 60,
    dayEndMinute: 10 * 60,
    slotMinutes: 15,
    durationMinutes: 15,
    takenMinutes: [9 * 60 + 15],
    capacity: 1,
    nowMinute: 9 * 60 + 1,
  });
  assert.deepEqual(slots, [9 * 60 + 15 + 15, 9 * 60 + 45]);
});

test('a second counter means a slot can be booked twice', () => {
  const slots = queue.availableSlots({
    dayStartMinute: 600, dayEndMinute: 660, slotMinutes: 30, durationMinutes: 30,
    takenMinutes: [600], capacity: 2,
  });
  assert.ok(slots.includes(600));
});
