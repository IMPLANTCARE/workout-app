// Нужен jsdom: npm i jsdom, затем node server/sync.integration.js
// Интеграционная проверка: настоящий сервер + два «телефона» в jsdom
const { JSDOM } = require('jsdom');
const fs = require('fs'), os = require('os'), path = require('path'), assert = require('assert');
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fit-int-'));
process.env.DATA_DIR = DIR;
const { start, setPass } = require('./server.js');
const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const sleep = ms => new Promise(r => setTimeout(r, ms));

function device(base, store) {
  const dom = new JSDOM(html, { runScripts: 'dangerously', url: 'https://fit.implantcare.online/', pretendToBeVisual: true,
    beforeParse(w) {
      for (const [k, v] of Object.entries(store || {})) w.localStorage.setItem(k, v);
      w.AudioContext = function () {}; w.scrollTo = () => {};
      w.fetch = (u, o) => fetch(base + '/' + u, o);
    } });
  const w = dom.window, doc = w.document;
  const q = s => doc.querySelector(s);
  const click = el => (typeof el === 'string' ? q(el) : el).dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
  const go = to => click([...doc.querySelectorAll('[data-a=nav]')].find(e => e.dataset.to === to));
  const type = (sel, v) => { const el = q(sel); el.value = v; el.dispatchEvent(new w.Event('input', { bubbles: true })); };
  const db = () => JSON.parse(w.localStorage.getItem('spina-v1'));
  const meta = () => JSON.parse(w.localStorage.getItem('spina-sync') || '{}');
  const login = async pin => { for (const n of pin) click([...doc.querySelectorAll('[data-a=pin]')].find(b => b.dataset.n === n)); await sleep(400); if (doc.querySelector('[data-a=nav]')) go('program'); };
  const refocus = async () => { w.document.dispatchEvent(new w.Event('visibilitychange')); await sleep(400); };
  return { w, doc, q, click, go, type, db, meta, login, refocus, text: () => doc.body.textContent, store: () => ({ 'spina-v1': w.localStorage.getItem('spina-v1'), 'spina-sync': w.localStorage.getItem('spina-sync') }) };
}

(async () => {
  setPass('1234');
  const srv = await start(0, '127.0.0.1'); const base = 'http://127.0.0.1:' + srv.address().port;
  // «иконка»: данные из первой версии — своя программа и одна тренировка
  const legacyA = { v: 1, program: { blocks: [{ id: 'b1', name: 'Мой блок', rounds: 7, exercises: [{ id: 'e1', name: 'Мост', type: 'reps', target: 15, perSide: true, note: '' }] }] },
    sessions: [{ id: 's1', date: '2026-11-28', start: 1000, end: 2000, blocksDone: 1, blocksTotal: 1, pain: 3 }], active: null };
  const A = device(base, { 'spina-v1': JSON.stringify(legacyA) });
  assert.match(A.text(), /Введите код/, 'без входа сразу экран кода'); assert.equal(A.q('[data-a=nav]'), null, 'приложение закрыто до входа');

  await A.login('0000'); assert.match(A.text(), /Неверный код/); assert.equal(A.meta().token, null);
  await A.login('1234');
  assert.match(A.text(), /Сохранено на сервере/, 'A: статус ok');
  let srvData = JSON.parse(fs.readFileSync(path.join(DIR, 'data.json'))).data;
  assert.equal(srvData.program.blocks[0].name, 'Мой блок'); assert.equal(srvData.sessions.length, 1);

  // «Safari»: копия первой версии со своей тренировкой и программой по умолчанию из прошлого
  const B = device(base, { 'spina-v1': JSON.stringify({ v: 1, program: { blocks: [{ id: 'x', name: 'Блок A', rounds: 5, exercises: [] }] },
    sessions: [{ id: 's2', date: '2026-11-27', start: 500, end: 900, blocksDone: 1, blocksTotal: 2, pain: 5 }], active: null }) });
  await B.login('1234');
  assert.equal(B.db().program.blocks[0].name, 'Мой блок', 'B получил программу A (при равенстве побеждает сервер)');
  assert.deepEqual(B.db().sessions.map(s => s.id), ['s2', 's1'], 'B: тренировки объединены');

  // правка на B → уходит на сервер → A видит при возвращении в приложение
  B.click('[data-a=editEx]'); B.type('#exName', 'Мост на одной ноге'); B.q('#exName').blur();
  await sleep(2200);
  await A.refocus();
  assert.equal(A.db().program.blocks[0].exercises[0].name, 'Мост на одной ноге', 'A получил правку B');
  assert.deepEqual(A.db().sessions.map(s => s.id), ['s2', 's1'], 'A получил тренировку B');

  // одновременные правки без связи: A меняет круги, B — позже — название блока. Побеждает более поздняя правка программы.
  A.go('program'); A.click('[data-a=rounds][data-d="1"]');   // A → 8 кругов, отправится через 1.5 с
  await sleep(50);
  B.go('program'); B.type('[data-f=blockName]', 'Блок спины'); // B позже
  await sleep(2500);
  await A.refocus(); await B.refocus();
  assert.equal(A.db().program.blocks[0].name, 'Блок спины'); assert.equal(B.db().program.blocks[0].name, 'Блок спины');
  assert.equal(JSON.stringify(A.db().program), JSON.stringify(B.db().program), 'обе копии одинаковые');

  // перезапуск приложения: всё сохранилось, вход помнится
  const A2 = device(base, A.store()); await sleep(400);
  assert.equal(A2.db().program.blocks[0].name, 'Блок спины'); assert.ok(A2.meta().token);
  A2.go('program'); assert.match(A2.text(), /Сохранено на сервере/);

  // сервер недоступен → правка остаётся на телефоне и уходит, когда связь вернётся
  srv.close(); A2.click('[data-a=rounds][data-d="1"]'); await sleep(2000);
  assert.match(A2.text(), /Сохранено на телефоне, отправлю позже/);
  const rounds = A2.db().program.blocks[0].rounds;
  const srv2 = await start(+base.split(':')[2], '127.0.0.1');
  A2.click('[data-a=syncNow]'); await sleep(500);
  assert.match(A2.text(), /Сохранено на сервере/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(DIR, 'data.json'))).data.program.blocks[0].rounds, rounds);
  A2.click('[data-a=logout]'); assert.match(A2.text(), /Введите код/, 'после выхода снова экран кода');
  srv2.close();
  console.log('ВСЕ ПРОВЕРКИ ПРОШЛИ');
  process.exit(0);
})().catch(e => { console.error('FAIL:', e.message); process.exit(1); });
