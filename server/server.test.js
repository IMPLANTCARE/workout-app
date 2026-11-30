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

test.before(async () => { setPass('1111'); srv = await start(0, '127.0.0.1'); base = 'http://127.0.0.1:' + srv.address().port; });
test.after(() => srv.close());

test('без входа данные не отдаются', async () => {
  assert.equal((await req('GET', '/api/data')).status, 401);
  assert.equal((await req('GET', '/api/data', null, 'f'.repeat(64))).status, 401);
});

test('вход, запись, конфликт версий', async () => {
  assert.equal((await req('POST', '/api/login', { password: 'nope' })).status, 401);
  const { json: { token } } = await req('POST', '/api/login', { password: '1111' });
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
  const { json: { token } } = await req('POST', '/api/login', { password: '1111' });
  setPass('2222');
  assert.equal((await req('GET', '/api/data', null, token)).status, 401);
});

test('5 неверных подряд — пауза; удачный вход сбрасывает счётчик', async () => {
  setPass('2222');
  for (let i = 0; i < 4; i++) assert.equal((await req('POST', '/api/login', { password: '000' + i })).status, 401);
  assert.equal((await req('POST', '/api/login', { password: '2222' })).status, 200);
  for (let i = 0; i < 4; i++) await req('POST', '/api/login', { password: '000' + i });
  const fifth = await req('POST', '/api/login', { password: '0009' });
  assert.equal(fifth.status, 401); assert.equal(fifth.json.left, 0);
  assert.equal((await req('POST', '/api/login', { password: '2222' })).status, 429, 'даже верный код ждёт паузу');
});

test('50 неверных — вход закрыт до нового кода', async () => {
  setPass('3333');
  fs.writeFileSync(path.join(DIR, 'lock.json'), JSON.stringify({ streak: 49, total: 49, until: 0 }));
  assert.equal((await req('POST', '/api/login', { password: '0000' })).status, 401);
  assert.equal((await req('POST', '/api/login', { password: '3333' })).status, 423);
  setPass('3333');
  assert.equal((await req('POST', '/api/login', { password: '3333' })).status, 200);
});
