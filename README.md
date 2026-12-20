# MeInQueue

A shared waiting system for anywhere people queue — the barber on the corner, the
clinic across town. A customer takes a token or books a slot, then watches a page
that keeps itself honest: when someone ahead cancels, is called, or turns out not
to show up, their number moves up and the estimated wait drops on its own.

The same system covers both ways of waiting, because they are the same queue seen
from two angles. A walk-in is due the moment they arrive; an appointment is due at
the time it was booked for. Order everyone by when they are due and one queue
serves a salon and a hospital alike.

## Try it

```bash
npm run seed     # two demo places with people already waiting
npm start        # http://localhost:3000
```

No dependencies and no build step: Node 22.5+ only, using its built-in
`node:sqlite`. The database is a single file at `data/meinqueue.db`.

The seed creates **Sharp Cuts** (a barber shop) and **Northside Clinic**, both with
the staff passcode `demo1234`.

| Page | What it is |
| --- | --- |
| `/` | Find a place, or reopen a token you already hold |
| `/join/<place>` | Take a token, with the live queue next to the form |
| `/book/<place>` | Book a slot on a chosen day |
| `/t/<code>` | The customer's live ticket — position, wait, cancel |
| `/staff` | Staff console: call, start, finish, no-show, settings |
| `/display/<place>` | Waiting-room screen for a TV |

Run the tests with `npm test` (queue arithmetic, HTTP API, opt-in alerts and live refresh ordering).

## How the wait is estimated

`server/queue.js` holds the arithmetic, kept free of the database so it can be
tested directly.

1. **Order.** Urgent first, then by *due time* — arrival time for a walk-in, slot
   time for an appointment — then by ticket id so the order never wobbles. A 15:00
   appointment therefore sits behind the walk-ins who arrived before 15:00 and
   ahead of anyone who walks in after it.
2. **Counters.** Each chair or doctor that is switched on is a server. Whoever is
   already in a chair holds it until their expected finish; an overrunning visit
   still leaves a minute on the clock rather than reporting a wait of zero.
3. **Deal the queue out.** Each waiting ticket goes to whichever counter frees up
   first. An appointment is never promised earlier than the slot it booked.
4. **Learn.** Configured service durations are only a starting point. As visits
   finish, the rolling average of the last 20 real ones is blended in, weighted up
   to 80% once there are enough samples. A shop that says 20 minutes but takes 30
   starts quoting 28 within a day.

Every change publishes a small server-sent event to everyone watching that place,
and each page refetches the view it is allowed to see — so nothing private travels
on a broadcast channel. If the stream drops, pages fall back to polling, and the
"live" dot goes grey rather than the page going quietly stale.

## What the parts are

```
server/
  index.js     HTTP server, pretty URLs, static files
  api.js       routes
  service.js   the domain: joining, booking, calling, finishing
  queue.js     pure queue arithmetic (ordering, waits, free slots)
  db.js        schema and queries (node:sqlite)
  events.js    server-sent-event fan-out per place
  auth.js      signed staff sessions (HMAC)
  time.js      time-zone arithmetic without a dependency
  seed.js      demo data
public/        one HTML file per page, shared UI and queue alert modules, one stylesheet
```

### Privacy

Phone numbers and notes never leave the staff console. Public boards and wall
displays show a token number and a shortened name (`Asha R.`), which is enough to
recognise yourself and not enough to identify a stranger. A ticket's own page is
reachable only with its 8-character code.

### Staff access

Each place has one staff passcode, chosen at setup and stored as a scrypt hash.
Signing in returns an HMAC-signed session token, good for 12 hours, that the
console keeps in local storage. There are no per-person staff accounts yet — see
below.

## API sketch

```
GET    /api/orgs                       list places
POST   /api/orgs                       create one (returns a staff session)
GET    /api/orgs/:slug                 public board
GET    /api/orgs/:slug/availability    free slots for ?date=&serviceId=
POST   /api/orgs/:slug/join            take a walk-in token
POST   /api/orgs/:slug/appointments    book a slot
GET    /api/orgs/:slug/stream          server-sent events

GET    /api/tickets/:code              a customer's own live view
POST   /api/tickets/:code/cancel       give up the spot

POST   /api/staff/login                slug + passcode -> token
GET    /api/staff/board                full queue with customer details
POST   /api/staff/call-next            call whoever is first
POST   /api/staff/tickets              add someone at the desk
POST   /api/staff/tickets/:id/:action  call | start | done | no_show | cancel | requeue
PATCH  /api/staff/org                  hours, mode, pause new tokens
POST   /api/staff/services             add a service   (PATCH /:id to edit)
POST   /api/staff/counters             add a counter   (PATCH /:id to edit)
```

## Running it for real

Set `PORT`, and `DB_PATH` if the database should live outside the repo. Set
`SESSION_SECRET` so staff sessions survive a restart. Put it behind TLS, and if
you use a reverse proxy, turn response buffering off on `/api/orgs/:slug/stream`
so events are not held back.

## Known limits

Deliberately not built yet, in rough order of how much they would matter:

- **SMS.** Enable alerts on each ticket page to receive a browser notification and beep
  when you are next and a separate alert when called. Closing the tab ends alerts. A provider hook in
  `service.js:setStatus` is the natural place for it.
- **One passcode per place**, so there is no record of which member of staff called
  whom. Per-staff accounts would also let the console show who is at which counter.
- **Slot capacity is counted per counter, not per person.** A clinic where Dr Rao
  and Dr Sethi keep separate books needs slots tied to a specific counter.
- **No breaks, holidays, or different hours per weekday.** Opening hours are one
  range that applies every day.
- **SQLite in one process.** Fine for a shop or a clinic; a chain with many
  branches on one deployment would want Postgres and a shared event bus.

## PR checks and disposable previews

GitHub Actions runs the test suite against the PR head on open, reopen and push. Add the `preview` label to request a fresh seeded preview after tests pass. Each new push while labeled repeats the check. Inspect **Actions → PR validation → Smoke test disposable preview**. Remove the label to stop requesting previews. The runner checks the home, join and ticket pages, seeded API and alert module over HTTP, then destroys its temporary database. The runner has no public URL.

For interactive QA on a reviewed checkout, run `npm run preview` with Node 24. Open the printed loopback link and use synthetic data only. Each launch uses a separate database, session secret and random port. Stop with Ctrl+C or wait 30 minutes. Run `npm run preview:check` for a one-shot check. These checks do not grant merge approval.
