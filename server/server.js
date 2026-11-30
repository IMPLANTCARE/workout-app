#!/usr/bin/env node
// Спина — серверная часть: одна база (JSON-файл) для всех устройств.
// Только встроенные модули Node.js (>= 18).
//   node server.js            — запустить сервер
//   node server.js setpass    — задать код входа: 4 цифры (спросит в консоли)
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = +(process.env.PORT || 8787);
const HOST = process.env.HOST || '127.0.0.1';
const DIR = process.env.DATA_DIR || '/var/lib/fit';
const MAX_BODY = 5 * 1024 * 1024;
const KEEP_BACKUPS = 30;

const p = f => path.join(DIR, f);
const readJSON = (f, def) => { try { return JSON.parse(fs.readFileSync(p(f), 'utf8')); } catch (e) { return def; } };
function writeJSON(f, obj) {
  const tmp = p(f + '.tmp');
  fs.writeFileSync(tmp, JSON.stringify(obj), { mode: 0o600 });
  fs.renameSync(tmp, p(f));
}
const hashPass = (pw, salt) => crypto.scryptSync(String(pw), salt, 32).toString('hex');
const today = () => new Date().toISOString().slice(0, 10);

function setPass(pw) {
  fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
  writeJSON('lock.json', { streak: 0, total: 0, until: 0 });
  const salt = crypto.randomBytes(16).toString('hex');
  // новый secret = все старые входы на устройствах сбрасываются
  writeJSON('auth.json', { salt, hash: hashPass(pw, salt), secret: crypto.randomBytes(32).toString('hex') });
}

function backup() {
  const src = p('data.json');
  if (!fs.existsSync(src)) return;
  const bdir = p('backups');
  fs.mkdirSync(bdir, { recursive: true, mode: 0o700 });
  const dst = path.join(bdir, 'data-' + today() + '.json');
  if (fs.existsSync(dst)) return;
  fs.copyFileSync(src, dst);
  const old = fs.readdirSync(bdir).filter(f => /^data-\d{4}-\d\d-\d\d\.json$/.test(f)).sort();
  for (const f of old.slice(0, Math.max(0, old.length - KEEP_BACKUPS))) fs.unlinkSync(path.join(bdir, f));
}

// Защита 4-значного кода от перебора (общая для всех, хранится на диске):
// 5 неверных подряд — пауза на час; 50 неверных с последнего удачного входа — вход закрыт до нового setpass.
const STREAK = 5, PAUSE = 60 * 60 * 1000, MAX_TOTAL = 50;
const lockState = () => readJSON('lock.json', { streak: 0, total: 0, until: 0 });

function tokenFor(auth) { return crypto.createHmac('sha256', auth.secret).update('spina-session').digest('hex'); }
function authed(req) {
  const auth = readJSON('auth.json', null); if (!auth) return false;
  const m = /^Bearer ([0-9a-f]{64})$/.exec(req.headers.authorization || '');
  return !!m && crypto.timingSafeEqual(Buffer.from(m[1]), Buffer.from(tokenFor(auth)));
}

function send(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
function body(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > MAX_BODY) { reject(Object.assign(new Error('too big'), { code: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch (e) { reject(Object.assign(e, { code: 400 })); } });
    req.on('error', reject);
  });
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  try {
    if (url.pathname === '/api/health') return send(res, 200, { ok: true });
    if (url.pathname === '/api/login' && req.method === 'POST') {
      const lock = lockState();
      if (lock.total >= MAX_TOTAL) return send(res, 423, { error: 'Вход закрыт после многих неверных попыток. Код нужно задать заново на сервере' });
      if (lock.until > Date.now()) return send(res, 429, { error: 'Много неверных попыток. Попробуй через ' + Math.ceil((lock.until - Date.now()) / 60000) + ' мин' });
      const { password } = await body(req);
      const auth = readJSON('auth.json', null);
      if (!auth) return send(res, 503, { error: 'Код на сервере не задан' });
      const ok = crypto.timingSafeEqual(Buffer.from(hashPass(password || '', auth.salt), 'hex'), Buffer.from(auth.hash, 'hex'));
      if (!ok) {
        lock.streak++; lock.total++;
        if (lock.streak % STREAK === 0) lock.until = Date.now() + PAUSE;
        writeJSON('lock.json', lock);
        console.warn(`Неверный код с ${ip}: подряд ${lock.streak}, всего ${lock.total}`);
        return send(res, 401, { error: 'Неверный код', left: lock.streak % STREAK === 0 ? 0 : STREAK - lock.streak % STREAK });
      }
      if (lock.streak || lock.total) writeJSON('lock.json', { streak: 0, total: 0, until: 0 });
      return send(res, 200, { token: tokenFor(auth) });
    }
    if (url.pathname === '/api/data') {
      if (!authed(req)) return send(res, 401, { error: 'Нужно войти' });
      const cur = readJSON('data.json', { rev: 0, data: null });
      if (req.method === 'GET') return send(res, 200, cur);
      if (req.method === 'PUT') {
        const { baseRev, data } = await body(req);
        if (!data || typeof data !== 'object' || !data.program || !Array.isArray(data.program.blocks) || !Array.isArray(data.sessions))
          return send(res, 400, { error: 'Неверные данные' });
        if (baseRev !== cur.rev) return send(res, 409, cur);
        backup();
        const next = { rev: cur.rev + 1, savedAt: Date.now(), data: { ...data, active: null } };
        writeJSON('data.json', next);
        return send(res, 200, { rev: next.rev });
      }
    }
    send(res, 404, { error: 'Нет такого адреса' });
  } catch (e) {
    send(res, e.code === 413 ? 413 : e.code === 400 ? 400 : 500, { error: e.code === 413 ? 'Слишком большой запрос' : e.code === 400 ? 'Неверный запрос' : 'Ошибка сервера' });
    if (!e.code) console.error(e);
  }
}

function start(port = PORT, host = HOST) {
  fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
  const srv = http.createServer(handle);
  return new Promise(r => srv.listen(port, host, () => r(srv)));
}

module.exports = { start, setPass };

if (require.main === module) {
  if (process.argv[2] === 'setpass') {
    const rl = require('readline').createInterface({ input: process.stdin, output: process.stdout });
    const ask = () => rl.question('Новый код входа (4 цифры): ', ans => {
      const pin = ans.trim();
      if (!/^\d{4}$/.test(pin)) { console.log('Нужно ровно 4 цифры.'); return ask(); }
      rl.close();
      setPass(pin);
      console.log('Код задан. Все устройства нужно подключить заново.');
    });
    ask();
  } else {
    start().then(() => console.log(`Спина: сервер на http://${HOST}:${PORT}, данные в ${DIR}`));
  }
}
