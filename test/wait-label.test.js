'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

// Load the browser module as ESM inside the CommonJS test suite.
const source = readFileSync(join(__dirname, '../public/js/app.js'), 'base64');
const app = import('data:text/javascript;base64,' + source);

test('fractional waits round up before splitting hours and minutes', async () => {
  const { waitLabel } = await app;
  assert.equal(waitLabel(0.1), '1 min');
  assert.equal(waitLabel(12.4), '13 min');
  assert.equal(waitLabel(59.9), '1 hr');
  assert.equal(waitLabel(60.1), '1 hr 1 min');
  assert.equal(waitLabel(119.5), '2 hr');
});

test('integer, immediate and unknown wait labels stay unchanged', async () => {
  const { waitLabel } = await app;
  assert.equal(waitLabel(61), '1 hr 1 min');
  assert.equal(waitLabel(60), '1 hr');
  assert.equal(waitLabel(5), '5 min');
  assert.equal(waitLabel(0), 'Now');
  assert.equal(waitLabel(-0.5), 'Now');
  assert.equal(waitLabel(null), '—');
});
