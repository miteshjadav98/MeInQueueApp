'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
const script = html.split('<script type="module">')[1].split('</script>')[0].replace(/^import .*$/gm, '');

function home() {
  const directory = Promise.withResolvers();
  const requests = [];
  const elements = new Map();
  function el(tag, props = {}, children = []) {
    return { tag, ...props, children: Array.from(children).filter(Boolean),
      append(child) { this.children.push(child); },
      addEventListener(type, fn) { this[type] = fn; },
      focus() { this.focused = true; } };
  }
  const $ = selector => {
    assert.ok(html.includes('id="' + selector.slice(1) + '"'));
    if (!elements.has(selector)) elements.set(selector, el('div', { value: '' }));
    return elements.get(selector);
  };
  const page = { $, el, store: { tickets: () => [] }, mountHeader() {}, notice() {}, location: {},
    api: { get(url) { requests.push(url); return directory.promise; } } };
  const loaded = vm.runInNewContext('(async () => {' + script + '})()', page);
  return { $, directory, loaded, requests, location: page.location };
}

test('directory filters late results by name or slug, retaining links without refetching', async () => {
  const { $, directory, loaded, requests, location } = home();
  const input = $('#place-search');
  input.value = '  NORTH ';
  directory.resolve({ orgs: [
    { name: 'First', slug: 'walk-in', kind: 'walkin' },
    { name: 'North Clinic', slug: 'care', kind: 'hybrid' },
  ] });
  await loaded;
  const rows = () => $('#orgs').children[0].children.filter(row => !row.hidden);
  const links = () => rows().flatMap(row => row.children.slice(1).map(a => a.href));
  assert.deepEqual(links(), ['/join/care', '/book/care']);
  input.value = 'ALK-';
  input.input();
  assert.deepEqual(links(), ['/join/walk-in']);
  input.value = 'absent';
  input.input();
  assert.equal(rows().length, 0);
  assert.equal($('#no-matches').hidden, false);
  $('#clear-search').click();
  assert.equal(input.focused, true);
  assert.equal(input.value, '');
  assert.equal($('#no-matches').hidden, true);
  assert.deepEqual(links(), ['/join/walk-in', '/join/care', '/book/care']);
  assert.deepEqual(requests, ['/api/orgs']);
  $('#code').value = 'abcd1234';
  await $('#find').submit({ preventDefault() {} });
  assert.equal(location.href, '/t/ABCD1234');
});

test('empty and unavailable directories retain their own messages during search', async () => {
  for (const offline of [false, true]) {
    const { $, directory, loaded } = home();
    if (offline) directory.reject(new Error('Offline'));
    else directory.resolve({ orgs: [] });
    await loaded;
    $('#place-search').value = 'clinic';
    $('#place-search').input();
    assert.equal($('#no-matches').hidden, true);
    if (offline) assert.match($('#orgs').textContent, /Could not load/);
    else assert.match($('#orgs').children[0].text, /No places yet/);
  }
});
