'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const DB_PATH = process.env.DB_PATH
  ? path.resolve(process.env.DB_PATH)
  : path.join(__dirname, '..', 'data', 'meinqueue.db');

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS orgs (
  id            INTEGER PRIMARY KEY,
  slug          TEXT    NOT NULL UNIQUE,
  name          TEXT    NOT NULL,
  kind          TEXT    NOT NULL DEFAULT 'hybrid',      -- walkin | appointment | hybrid
  category      TEXT    NOT NULL DEFAULT 'shop',        -- shop | clinic | other
  timezone      TEXT    NOT NULL DEFAULT 'UTC',
  open_minute   INTEGER NOT NULL DEFAULT 540,
  close_minute  INTEGER NOT NULL DEFAULT 1140,
  slot_minutes  INTEGER NOT NULL DEFAULT 15,
  accepting     INTEGER NOT NULL DEFAULT 1,
  passcode_hash TEXT    NOT NULL,
  created_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS services (
  id               INTEGER PRIMARY KEY,
  org_id           INTEGER NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  name             TEXT    NOT NULL,
  duration_minutes INTEGER NOT NULL DEFAULT 15,
  active           INTEGER NOT NULL DEFAULT 1,
  sort_order       INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_services_org ON services(org_id);

CREATE TABLE IF NOT EXISTS counters (
  id      INTEGER PRIMARY KEY,
  org_id  INTEGER NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  name    TEXT    NOT NULL,
  active  INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_counters_org ON counters(org_id);

CREATE TABLE IF NOT EXISTS tickets (
  id            INTEGER PRIMARY KEY,
  org_id        INTEGER NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  service_id    INTEGER REFERENCES services(id) ON DELETE SET NULL,
  counter_id    INTEGER REFERENCES counters(id) ON DELETE SET NULL,
  code          TEXT    NOT NULL UNIQUE,
  token_number  INTEGER NOT NULL,
  service_date  TEXT    NOT NULL,
  kind          TEXT    NOT NULL DEFAULT 'walkin',      -- walkin | appointment
  priority      INTEGER NOT NULL DEFAULT 0,
  customer_name TEXT    NOT NULL,
  phone         TEXT,
  notes         TEXT,
  status        TEXT    NOT NULL DEFAULT 'waiting',     -- waiting called serving done cancelled no_show
  scheduled_at  INTEGER,
  created_at    INTEGER NOT NULL,
  called_at     INTEGER,
  started_at    INTEGER,
  finished_at   INTEGER
);
CREATE INDEX IF NOT EXISTS idx_tickets_org_status ON tickets(org_id, status);
CREATE INDEX IF NOT EXISTS idx_tickets_org_date   ON tickets(org_id, service_date);
CREATE INDEX IF NOT EXISTS idx_tickets_scheduled  ON tickets(org_id, scheduled_at);
`;

function open(dbPath = DB_PATH) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(SCHEMA);
  return db;
}

const db = open();

/* ---------------------------------------------------------------- helpers */

const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no look-alike characters

function randomCode(length = 8) {
  const bytes = crypto.randomBytes(length);
  let out = '';
  for (const byte of bytes) out += ALPHABET[byte % ALPHABET.length];
  return out;
}

function hashPasscode(passcode) {
  const salt = crypto.randomBytes(16);
  const derived = crypto.scryptSync(String(passcode), salt, 32);
  return `scrypt$${salt.toString('hex')}$${derived.toString('hex')}`;
}

function verifyPasscode(passcode, stored) {
  const [scheme, saltHex, hashHex] = String(stored || '').split('$');
  if (scheme !== 'scrypt' || !saltHex || !hashHex) return false;
  const derived = crypto.scryptSync(String(passcode), Buffer.from(saltHex, 'hex'), 32);
  const expected = Buffer.from(hashHex, 'hex');
  return derived.length === expected.length && crypto.timingSafeEqual(derived, expected);
}

function slugify(name) {
  return String(name)
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'org';
}

function uniqueSlug(base) {
  let slug = slugify(base);
  let attempt = 1;
  while (db.prepare('SELECT 1 FROM orgs WHERE slug = ?').get(slug)) {
    attempt += 1;
    slug = `${slugify(base)}-${attempt}`;
  }
  return slug;
}

function uniqueTicketCode() {
  for (;;) {
    const code = randomCode(8);
    if (!db.prepare('SELECT 1 FROM tickets WHERE code = ?').get(code)) return code;
  }
}

/* ------------------------------------------------------------------ reads */

const getOrgBySlug = (slug) => db.prepare('SELECT * FROM orgs WHERE slug = ?').get(slug);
const getOrgById = (id) => db.prepare('SELECT * FROM orgs WHERE id = ?').get(id);
const listOrgs = () => db.prepare('SELECT slug, name, kind, category FROM orgs ORDER BY created_at DESC LIMIT 50').all();

const listServices = (orgId, onlyActive = false) => db.prepare(
  `SELECT * FROM services WHERE org_id = ?${onlyActive ? ' AND active = 1' : ''} ORDER BY sort_order, id`,
).all(orgId);

const listCounters = (orgId, onlyActive = false) => db.prepare(
  `SELECT * FROM counters WHERE org_id = ?${onlyActive ? ' AND active = 1' : ''} ORDER BY id`,
).all(orgId);

const getTicketByCode = (code) => db.prepare('SELECT * FROM tickets WHERE code = ?').get(code);
const getTicketById = (id) => db.prepare('SELECT * FROM tickets WHERE id = ?').get(id);

/** Everything that still has to happen today, plus already-open appointments. */
const listOpenTickets = (orgId) => db.prepare(
  `SELECT * FROM tickets
     WHERE org_id = ? AND status IN ('waiting','called','serving')
     ORDER BY id`,
).all(orgId);

const listDayTickets = (orgId, serviceDate) => db.prepare(
  'SELECT * FROM tickets WHERE org_id = ? AND service_date = ? ORDER BY id',
).all(orgId, serviceDate);

/** Rolling average of how long recent visits really took, per service. */
function recentDurationSamples(orgId, limitPerService = 20) {
  const rows = db.prepare(
    `SELECT service_id, started_at, finished_at FROM tickets
       WHERE org_id = ? AND status = 'done' AND started_at IS NOT NULL AND finished_at IS NOT NULL
       ORDER BY finished_at DESC LIMIT 400`,
  ).all(orgId);

  const buckets = new Map();
  for (const row of rows) {
    const minutes = (row.finished_at - row.started_at) / 60000;
    if (!(minutes > 0) || minutes > 480) continue;
    const bucket = buckets.get(row.service_id) || [];
    if (bucket.length >= limitPerService) continue;
    bucket.push(minutes);
    buckets.set(row.service_id, bucket);
  }

  const samples = new Map();
  for (const [serviceId, values] of buckets) {
    const total = values.reduce((a, b) => a + b, 0);
    samples.set(serviceId, { avgMinutes: total / values.length, count: values.length });
  }
  return samples;
}

function nextTokenNumber(orgId, serviceDate) {
  const row = db.prepare(
    'SELECT MAX(token_number) AS maxToken FROM tickets WHERE org_id = ? AND service_date = ?',
  ).get(orgId, serviceDate);
  return (row?.maxToken || 0) + 1;
}

module.exports = {
  db, open, DB_PATH,
  randomCode, hashPasscode, verifyPasscode, slugify, uniqueSlug, uniqueTicketCode,
  getOrgBySlug, getOrgById, listOrgs, listServices, listCounters,
  getTicketByCode, getTicketById, listOpenTickets, listDayTickets,
  recentDurationSamples, nextTokenNumber,
};
