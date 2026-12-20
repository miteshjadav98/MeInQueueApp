'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '../public/ticket.html'), 'utf8');
const script = html.split('<script type="module">')[1].split('</script>')[0].replace(/^import .*$/gm, '');

async function openTicket(clipboard, offline = false) {
  const elements = new Map();
  const $ = selector => {
    if (!elements.has(selector)) {
      const tag = html.match(new RegExp('<[^>]*id="' + selector.slice(1) + '"[^>]*>'))?.[0];
      assert.ok(tag, selector);
      elements.set(selector, { hidden: tag.includes(' hidden'), children: [], append() {},
        addEventListener(type, handler) { this[type] = handler; } });
    }
    return elements.get(selector);
  };
  const ticket = { code: 'ABCD1234', status: 'serving', org: { slug: 'shop', name: 'Shop' } };
  const api = { async get(url) {
    if (offline) throw new Error('Offline');
    return url.startsWith('/api/tickets/') ? { ticket } : { waiting: [], nowServing: [] };
  } };
  await vm.runInNewContext('(async () => {' + script + '})()', {
    $, api, navigator: { clipboard }, location: { pathname: '/t/abcd1234' }, document: {},
    store: { rememberTicket() {} }, STATUS_LABEL: {}, STATUS_TONE: {},
    el() {}, mountHeader() {}, bindLiveDot() {}, notice() {}, live() {}, setInterval() {},
  });
  return $;
}

test('copy writes just the visible code on activation and announces only after success', async () => {
  const writes = [];
  const pending = Promise.withResolvers();
  const $ = await openTicket({ writeText(code) { writes.push(code); return pending.promise; } });
  assert.deepEqual(writes, []);
  assert.equal($('#copy-code').hidden, false);
  const click = $('#copy-code').click();
  await $('#copy-code').click();
  assert.deepEqual(writes, ['ABCD1234']);
  assert.equal($('#copy-status').textContent, '');
  pending.resolve();
  await click;
  assert.match($('#copy-status').textContent, /copied/i);
});

test('copy remains hidden when the ticket cannot load', async () => {
  const $ = await openTicket(undefined, true);
  assert.equal($('#copy-code').hidden, true);
});

test('unavailable or denied clipboard leaves the code visible with a manual copy hint', async () => {
  for (const clipboard of [undefined, { async writeText() { throw new Error('Denied'); } }]) {
    const $ = await openTicket(clipboard);
    await $('#copy-code').click();
    assert.equal($('#code-text').textContent, 'ABCD1234');
    assert.match($('#copy-status').textContent, /manually/i);
    assert.doesNotMatch($('#copy-status').textContent, /copied/i);
    assert.ok(!$('#copy-code').disabled);
  }
});
