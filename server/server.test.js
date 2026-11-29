'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fit-'));
process.env.DATA_DIR = DIR;
const { start, setPass } = require('./server');

let srv, base;
const req = (m, u, b, tok) => fetch(base + u, { method: m, headers: { 'Content-Type': 'application/json', ...(tok ? { Authorization: 'Bearer ' + tok } : {}) }, body: b && JSON.stringify(b) })
  .then(async r => ({ status: r.status, json: await r.json() }));
const sample = n => ({ v: 1, program: { updatedAt: n, blocks: [] }, sessions: [], active: { x: 1 } });

test.before(async () => { setPass('secret-1'); srv = await start(0, '127.0.0.1'); base = 'http://127.0.0.1:' + srv.address().port; });
test.after(() => srv.close());

test('без входа данные не отдаются', async () => {
  assert.equal((await req('GET', '/api/data')).status, 401);
  assert.equal((await req('GET', '/api/data', null, 'f'.repeat(64))).status, 401);
});

test('вход, запись, конфликт версий', async () => {
  assert.equal((await req('POST', '/api/login', { password: 'nope' })).status, 401);
  const { json: { token } } = await req('POST', '/api/login', { password: 'secret-1' });
  assert.match(token, /^[0-9a-f]{64}$/);
  assert.deepEqual((await req('GET', '/api/data', null, token)).json, { rev: 0, data: null });
  assert.deepEqual((await req('PUT', '/api/data', { baseRev: 0, data: sample(1) }, token)).json, { rev: 1 });
  const got = (await req('GET', '/api/data', null, token)).json;
  assert.equal(got.rev, 1); assert.equal(got.data.program.updatedAt, 1); assert.equal(got.data.active, null);
  const stale = await req('PUT', '/api/data', { baseRev: 0, data: sample(2) }, token);
  assert.equal(stale.status, 409); assert.equal(stale.json.rev, 1);
  assert.equal((await req('PUT', '/api/data', { baseRev: 1, data: { bad: 1 } }, token)).status, 400);
  assert.equal((await req('PUT', '/api/data', { baseRev: 1, data: sample(3) }, token)).json.rev, 2);
  assert.ok(fs.readdirSync(path.join(DIR, 'backups')).length === 1);
});

test('новый пароль сбрасывает старые входы', async () => {
  const { json: { token } } = await req('POST', '/api/login', { password: 'secret-1' });
  setPass('secret-2');
  assert.equal((await req('GET', '/api/data', null, token)).status, 401);
});

test('после 10 неудач — пауза', async () => {
  for (let i = 0; i < 10; i++) await req('POST', '/api/login', { password: 'x' + i });
  assert.equal((await req('POST', '/api/login', { password: 'secret-2' })).status, 429);
});
