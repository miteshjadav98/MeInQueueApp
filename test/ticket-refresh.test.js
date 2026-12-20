const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');

test('late ticket reads cannot repeat called alerts or undo cancellation', async () => {
  const { queueAlerts } = await import('../public/js/queue-alerts.mjs');
  const html = fs.readFileSync(require('node:path').join(__dirname, '../public/ticket.html'), 'utf8');
  const source = html.split('<script type="module">')[1].split('</script>')[0].replace(/^import .*$/gm, '');
  const messages = [];
  const handlers = {};
  const noop = () => {};
  const permission = { permission: 'granted' };
  const response = status => ({ ticket: { status, token: 2, peopleAhead: 1, org: { slug: 'shop' } } });
  let read = () => response('waiting');
  let refresh;
  const page = { queueAlerts, alerts: { enable: () => true, fire: title => messages.push(title) },
    Notification: permission, window: { Notification: permission }, document: {}, location: { pathname: '/t/A' },
    mountHeader: noop, bindLiveDot: noop, store: { rememberTicket: noop }, setInterval: noop,
    STATUS_LABEL: {}, STATUS_TONE: {}, waitLabel: noop, clockLabel: noop, confirm: () => true,
    notice: (_, message) => { if (message && !message.includes('released')) throw Error(message); },
    $: id => ({ addEventListener: (_, fn) => { handlers[id] = fn; } }),
    live: (_, fn) => { refresh = fn; },
    api: { get: url => url.includes('/tickets/') ? read() : null, post: () => response('cancelled') } };
  await vm.runInNewContext('(async () => {' + source + '})()', page);
  await handlers['#notify']();
  const late = Promise.withResolvers();
  read = () => late.promise;
  const pending = refresh();
  read = () => response('called');
  await refresh();
  late.resolve(response('waiting'));
  await pending;
  await refresh();
  assert.equal(messages.length, 1);
  const old = Promise.withResolvers();
  read = () => old.promise;
  const inFlight = refresh();
  await handlers['#cancel']();
  old.resolve(response('called'));
  await inFlight;
  assert.equal(messages.length, 1);
});

