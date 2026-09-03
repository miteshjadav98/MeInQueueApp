'use strict';

/** Milliseconds the given IANA zone is ahead of UTC at instant `ts`. */
function zoneOffset(ts, tz) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(ts)).reduce((acc, p) => (acc[p.type] = p.value, acc), {});
  const asUTC = Date.UTC(
    Number(parts.year), Number(parts.month) - 1, Number(parts.day),
    Number(parts.hour) % 24, Number(parts.minute), Number(parts.second),
  );
  return asUTC - ts;
}

/** 'YYYY-MM-DD' for the instant `ts` as seen in `tz`. */
function localDate(ts, tz) {
  const p = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date(ts));
  return p; // en-CA already formats as YYYY-MM-DD
}

/** Minutes since local midnight for `ts` in `tz`. */
function localMinuteOfDay(ts, tz) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hour12: false, hour: '2-digit', minute: '2-digit',
  }).formatToParts(new Date(ts)).reduce((acc, p) => (acc[p.type] = p.value, acc), {});
  return (Number(parts.hour) % 24) * 60 + Number(parts.minute);
}

/** Epoch ms for a wall-clock date ('YYYY-MM-DD') + minute-of-day in `tz`. */
function localToInstant(dateStr, minuteOfDay, tz) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const guess = Date.UTC(y, m - 1, d, 0, 0) + minuteOfDay * 60000;
  // Two passes settle the DST boundary cases.
  let ts = guess - zoneOffset(guess, tz);
  ts = guess - zoneOffset(ts, tz);
  return ts;
}

/** 'HH:MM' rendering of a minute-of-day. */
function minuteToHHMM(minute) {
  const m = ((Math.round(minute) % 1440) + 1440) % 1440;
  return String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');
}

/** 'HH:MM' -> minute-of-day, or null when unparseable. */
function hhmmToMinute(value) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(value ?? '').trim());
  if (!match) return null;
  const h = Number(match[1]);
  const m = Number(match[2]);
  if (h > 23 || m > 59) return null;
  return h * 60 + m;
}

function isValidTimezone(tz) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

module.exports = {
  zoneOffset, localDate, localMinuteOfDay, localToInstant,
  minuteToHHMM, hhmmToMinute, isValidTimezone,
};
