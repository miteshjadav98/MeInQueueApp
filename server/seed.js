'use strict';

/**
 * Fills an empty database with two believable places so the app can be tried
 * out immediately. Safe to re-run: it skips places that already exist.
 *
 *   npm run seed
 */

const store = require('./db');
const { db } = store;
const time = require('./time');

const PASSCODE = process.env.SEED_PASSCODE || 'demo1234';
const TZ = process.env.SEED_TZ || 'Asia/Kolkata';

function createOrg(spec) {
  if (store.getOrgBySlug(spec.slug)) {
    console.log(`· ${spec.slug} already exists, leaving it alone`);
    return null;
  }
  db.prepare(
    `INSERT INTO orgs (slug, name, kind, category, timezone, open_minute, close_minute, slot_minutes, passcode_hash, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    spec.slug, spec.name, spec.kind, spec.category, TZ,
    time.hhmmToMinute(spec.opens), time.hhmmToMinute(spec.closes), spec.slotMinutes,
    store.hashPasscode(PASSCODE), Date.now(),
  );
  const org = store.getOrgBySlug(spec.slug);

  const insertService = db.prepare('INSERT INTO services (org_id, name, duration_minutes, sort_order) VALUES (?, ?, ?, ?)');
  spec.services.forEach((service, index) => insertService.run(org.id, service[0], service[1], index));

  const insertCounter = db.prepare('INSERT INTO counters (org_id, name) VALUES (?, ?)');
  for (const name of spec.counters) insertCounter.run(org.id, name);

  console.log(`✓ ${spec.name} → /join/${org.slug}`);
  return org;
}

function addTicket(org, { name, phone, minutesAgo, status, serviceIndex = 0, startedMinutesAgo = null }) {
  const now = Date.now();
  const services = store.listServices(org.id);
  const counters = store.listCounters(org.id);
  const createdAt = now - minutesAgo * 60000;
  const serviceDate = time.localDate(createdAt, org.timezone);

  db.prepare(
    `INSERT INTO tickets (org_id, service_id, counter_id, code, token_number, service_date, kind, priority,
                          customer_name, phone, status, created_at, called_at, started_at)
     VALUES (?, ?, ?, ?, ?, ?, 'walkin', 0, ?, ?, ?, ?, ?, ?)`,
  ).run(
    org.id,
    services[serviceIndex].id,
    status === 'waiting' ? null : counters[0].id,
    store.uniqueTicketCode(),
    store.nextTokenNumber(org.id, serviceDate),
    serviceDate,
    name, phone, status, createdAt,
    status === 'waiting' ? null : now - (startedMinutesAgo ?? 5) * 60000,
    status === 'serving' ? now - (startedMinutesAgo ?? 5) * 60000 : null,
  );
}

const barbers = createOrg({
  slug: 'sharp-cuts', name: 'Sharp Cuts', kind: 'hybrid', category: 'shop',
  opens: '09:00', closes: '20:00', slotMinutes: 15,
  services: [['Haircut', 20], ['Haircut and beard', 35], ['Kids cut', 15]],
  counters: ['Chair 1', 'Chair 2'],
});

if (barbers) {
  addTicket(barbers, { name: 'Rahul Mehta', phone: '9876500001', minutesAgo: 32, status: 'serving', startedMinutesAgo: 8 });
  addTicket(barbers, { name: 'Priya Nair', phone: '9876500002', minutesAgo: 28, status: 'waiting', serviceIndex: 1 });
  addTicket(barbers, { name: 'Sameer Iqbal', phone: '9876500003', minutesAgo: 21, status: 'waiting' });
  addTicket(barbers, { name: 'Divya Shah', phone: '9876500004', minutesAgo: 9, status: 'waiting', serviceIndex: 2 });
}

const clinic = createOrg({
  slug: 'northside-clinic', name: 'Northside Clinic', kind: 'hybrid', category: 'clinic',
  opens: '08:00', closes: '18:00', slotMinutes: 15,
  services: [['General consultation', 15], ['Follow-up', 10], ['Dressing and injections', 10]],
  counters: ['Dr Rao', 'Dr Fernandes', 'Dr Sethi'],
});

if (clinic) {
  addTicket(clinic, { name: 'Anita Bose', phone: '9876500011', minutesAgo: 18, status: 'serving', startedMinutesAgo: 4 });
  addTicket(clinic, { name: 'Joseph Mathew', phone: '9876500012', minutesAgo: 12, status: 'waiting' });
  addTicket(clinic, { name: 'Farah Sheikh', phone: '9876500013', minutesAgo: 5, status: 'waiting', serviceIndex: 1 });
}

console.log(`\nStaff passcode for both places: ${PASSCODE}`);
console.log('Start the app with `npm start`, then open http://localhost:3000');
