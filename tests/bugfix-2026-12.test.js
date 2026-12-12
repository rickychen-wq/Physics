'use strict';
/* 2026-12 修正的回歸測試：推播多身分、換人接手的任期篩選、重複折算、通知有送到。
   全部跑在記憶體裡的假 Firestore，不會碰到正式資料。 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');

const root = path.resolve(__dirname, '..');

/* ---------- 記憶體版 Firestore ---------- */
function makeDb() {
  const store = {};
  let auto = 0;
  class TS {
    constructor(ms) { this._ms = ms; }
    toDate() { return new Date(this._ms); }
    toMillis() { return this._ms; }
    static fromDate(d) { return new TS(+d); }
  }
  const SERVER = { __server: true };
  const col = (c) => store[c] || (store[c] = {});
  const norm = (o) => {
    const r = {};
    for (const [k, v] of Object.entries(o)) {
      r[k] = v === SERVER ? new TS(Date.now()) : (v instanceof Date ? TS.fromDate(v) : v);
    }
    return r;
  };
  const val = (v) => (v && v.toMillis ? v.toMillis() : v instanceof Date ? +v : v);
  const snapDoc = (c, id) => {
    const d = col(c)[id];
    return { id, exists: !!d, data: () => (d ? { ...d } : undefined), ref: docRef(c, id) };
  };
  function docRef(c, id) {
    return {
      id,
      get: async () => snapDoc(c, id),
      set: async (data, opt) => {
        col(c)[id] = opt && opt.merge && col(c)[id] ? { ...col(c)[id], ...norm(data) } : norm(data);
      },
      update: async (data) => { col(c)[id] = { ...col(c)[id], ...norm(data) }; },
      delete: async () => { delete col(c)[id]; },
      onSnapshot: (cb) => { cb(snapDoc(c, id)); return () => {}; }
    };
  }
  function query(c, wh) {
    const run = () => {
      const docs = Object.keys(col(c))
        .filter((id) => wh.every((w) => {
          const a = val(col(c)[id][w.f]), b = val(w.v);
          return w.op === '==' ? a === b : w.op === '>' ? a > b : w.op === '<' ? a < b : false;
        }))
        .map((id) => snapDoc(c, id));
      return { docs, size: docs.length, empty: !docs.length, forEach: (fn) => docs.forEach(fn) };
    };
    return {
      where: (f, op, v) => query(c, wh.concat([{ f, op, v }])),
      get: async () => run(),
      onSnapshot: (cb) => { cb(run()); return () => {}; },
      doc: (id) => docRef(c, id || 'auto' + ++auto),
      add: async (data) => { const id = 'auto' + ++auto; col(c)[id] = norm(data); return docRef(c, id); }
    };
  }
  const db = {
    collection: (c) => query(c, []),
    batch() {
      const ops = [];
      return {
        set: (r, d, o) => ops.push(() => r.set(d, o)),
        update: (r, d) => ops.push(() => r.update(d)),
        delete: (r) => ops.push(() => r.delete()),
        commit: async () => { for (const f of ops) await f(); }
      };
    },
    async runTransaction(fn) {
      const writes = [];
      const tx = {
        get: (r) => r.get(),
        set: (r, d, o) => { writes.push(() => r.set(d, o)); return tx; },
        update: (r, d) => { writes.push(() => r.update(d)); return tx; },
        delete: (r) => { writes.push(() => r.delete()); return tx; }
      };
      const out = await fn(tx);
      for (const w of writes) await w();
      return out;
    }
  };
  function firestore() { return db; }
  firestore.FieldValue = { serverTimestamp: () => SERVER };
  firestore.Timestamp = TS;
  return { store, firebase: { apps: [], initializeApp() { this.apps.push({}); }, firestore }, TS };
}

function load() {
  const fake = makeDb();
  const ls = new Map();
  const fetches = [];
  const sub = {
    endpoint: 'https://push.example/dev-1',
    unsubscribed: 0,
    toJSON() { return { endpoint: this.endpoint, keys: { p256dh: 'k', auth: 'a' } }; },
    unsubscribe() { this.unsubscribed++; sandbox.__sub = null; return Promise.resolve(true); }
  };
  const reg = {
    pushManager: {
      getSubscription: () => Promise.resolve(sandbox.__sub),
      subscribe: () => { sandbox.__sub = sub; return Promise.resolve(sub); }
    }
  };
  const sandbox = {
    console: { ...console, info() {}, warn() {} },
    firebase: fake.firebase,
    document: {}, setTimeout, clearTimeout, requestAnimationFrame() {},
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    localStorage: {
      getItem: (k) => (ls.has(k) ? ls.get(k) : null),
      setItem: (k, v) => ls.set(k, String(v)),
      removeItem: (k) => ls.delete(k)
    },
    Notification: { permission: 'granted', requestPermission: () => Promise.resolve('granted') },
    PushManager: function () {},
    navigator: {
      userAgent: 'Android',
      serviceWorker: {
        register: () => Promise.resolve(reg),
        ready: Promise.resolve(reg),
        getRegistration: () => Promise.resolve(reg)
      }
    },
    matchMedia: () => ({ matches: false }),
    fetch: (url, opt) => { fetches.push(JSON.parse(opt.body)); return Promise.resolve({ json: () => Promise.resolve({ results: [] }) }); },
    __sub: null
  };
  sandbox.window = sandbox;
  vm.runInNewContext(fs.readFileSync(path.join(root, 'shared.js'), 'utf8'), sandbox, { filename: 'shared.js' });
  const T = sandbox.window.TPS;
  T.setAdminKey('test-key');
  return { T, store: fake.store, TS: fake.TS, sub, sandbox, fetches };
}
const count = (o) => Object.keys(o || {}).length;
const H = (pw) => crypto.createHash('sha256').update('tps.ps-taiwan.2026|' + pw).digest('hex');

(async () => {
  /* ---- 1. 同一台裝置可以同時開後台和檢視台的通知，互不影響 ---- */
  {
    const { T, store, sub, sandbox } = load();
    await T.subscribePush('admin', '秘書長');
    await T.subscribePush('stats', '檢視者');
    const subs = Object.values(store.pushSubs);
    assert.equal(subs.length, 2, '兩個身分各一筆訂閱');
    assert.deepEqual(subs.map((s) => s.scope).sort(), ['admin', 'stats']);
    assert.equal((await T.pushStatus('admin')).on, true);
    assert.equal((await T.pushStatus('stats')).on, true);

    await T.unsubscribePush('stats');
    assert.equal((await T.pushStatus('admin')).on, true, '關掉檢視台不影響後台');
    assert.equal(sub.unsubscribed, 0, '還有身分在用，裝置訂閱要保留');
    await T.unsubscribePush('admin');
    assert.equal(sub.unsubscribed, 1, '最後一個身分關掉才真的退訂');
    assert.equal(count(store.pushSubs), 0);
    assert.equal(sandbox.__sub, null);
  }

  /* ---- 2. 舊格式訂閱打開 App 時自動轉成新格式 ---- */
  {
    const { T, store, sub, sandbox } = load();
    sandbox.__sub = sub;
    const legacyId = T._sha256(sub.endpoint).slice(0, 24);
    store.pushSubs = { [legacyId]: { scope: 'admin', endpoint: sub.endpoint, keys: { p256dh: 'k', auth: 'a' } } };
    T.adminLogin('0423');
    assert.equal(await T.syncPush('admin', '秘書長'), true);
    const docs = Object.entries(store.pushSubs);
    assert.equal(docs.length, 1, '舊格式那筆要刪掉，避免收到兩次');
    assert.notEqual(docs[0][0], legacyId);
    assert.equal(docs[0][1].scope, 'admin');
  }

  /* ---- 3. 資料庫那筆不見了（例如被清掉），打開 App 會自動補回 ---- */
  {
    const { T, store } = load();
    T.adminLogin('0423');
    await T.subscribePush('admin', '秘書長');
    store.pushSubs = {};
    assert.equal(await T.syncPush('admin', '秘書長'), true);
    assert.equal(count(store.pushSubs), 1);
    // 從沒開過通知的身分不會被自動訂閱
    assert.equal(await T.syncPush('stats', '檢視者'), false);
    assert.equal(count(store.pushSubs), 1);
  }

  /* ---- 4. 換人接手：上限只算這一任、通知只看這一任 ---- */
  {
    const { T, store, TS } = load();
    const em = 'conf@ps-taiwan.org';
    const start = new Date(2026, 11, 1);
    store.accounts = { [em]: { name: '新任', term: 2, active: true, pwHash: H('test1234'), termStartAt: TS.fromDate(start) } };
    store.overtimeRequests = {
      a: { email: em, term: 1, ym: '2026-12', dateKey: '2026-12-01', hours: 4, status: 'approved' },
      b: { email: em, term: 2, ym: '2026-12', dateKey: '2026-12-01', hours: 1, status: 'pending' }
    };
    assert.equal(await T.monthlyOvertimeHours(em, '2026-12', 2), 1);
    assert.equal(await T.monthlyOvertimeHours(em, '2026-12'), 5, '不給任期時維持舊行為');
    assert.equal(await T.dayOvertimeHours(em, '2026-12-01', 2), 1);
    store.leaveRequests = {
      p: { email: em, term: 1, type: 'period', status: 'approved', hours: 7 },
      q: { email: em, term: 2, type: 'period', status: 'pending', hours: 3 }
    };
    assert.deepEqual([...(await T.myLeavesForLimit(em, 2)).map((x) => x.id)], ['q']);

    store.notices = {
      old: { email: em, title: '前任的', createdAt: TS.fromDate(new Date(2026, 10, 1)) },
      cur: { email: em, title: '新任的', createdAt: TS.fromDate(new Date(2026, 11, 2)) }
    };
    await T.login(em, 'test1234');
    let seen;
    T.watchMyNotices((l) => { seen = [...l.map((n) => n.title)]; });
    assert.deepEqual(seen, ['新任的']);
  }

  /* ---- 5. 兩台裝置同時開後台：到期折算只記一筆 ---- */
  {
    const { T, store, TS } = load();
    const em = 'office@ps-taiwan.org';
    store.accounts = { [em]: { name: '甲', active: true } };
    store.balances = { [em]: { annualCarry: 14, annualCarryExpire: TS.fromDate(new Date(2025, 11, 31, 23, 59)), annualCurrent: 70 } };
    T.adminLogin('0423');
    const now = new Date(2026, 0, 2);
    await Promise.all([T.checkCarryExpiry(em, now), T.checkCarryExpiry(em, now)]);
    assert.equal(count(store.settlements), 1, '同一批到期只會有一筆結算');
    assert.equal(store.balances[em].annualCarry, 0);
    assert.equal(store.balances[em].annualCurrent, 70);
    // 再跑一次不會多記
    const r = await T.checkCarryExpiry(em, now);
    assert.deepEqual(JSON.parse(JSON.stringify(r)), { annual: 0, comp: 0 });
    assert.equal(count(store.settlements), 1);
  }

  /* ---- 6. 自動發特休：同時跑兩次只發一次 ---- */
  {
    const { T, store, TS } = load();
    const em = 'cjp@ps-taiwan.org';
    store.accounts = { [em]: { name: '乙', active: true, hireDate: TS.fromDate(new Date(2019, 8, 2)) } };
    store.balances = { [em]: { annualCarry: 7, annualCarryExpire: null, annualCurrent: 105 } };
    T.adminLogin('0423');
    const now = new Date(2026, 8, 3);
    await Promise.all([T.autoGrantIfDue(em, now), T.autoGrantIfDue(em, now)]);
    assert.equal(count(store.settlements), 1);
    assert.equal(store.accounts[em].lastGrantAnniv, '2026-09-02');
    assert.equal(store.balances[em].annualCarry, 105);
    assert.equal(store.balances[em].annualCurrent, 105);
    const again = await T.autoGrantIfDue(em, now);
    assert.equal(again.granted, false);
  }

  /* ---- 7. 送出假單：回報成功前通知已經寫好、推播已經送出 ---- */
  {
    const { T, store, fetches } = load();
    const em = 'office@ps-taiwan.org';
    store.accounts = {
      [em]: { name: '甲', term: 1, active: true, pwHash: H('test1234') },
      'cjp@ps-taiwan.org': { name: '乙', term: 1, active: true }
    };
    store.pushSubs = { s1: { scope: 'admin', endpoint: 'https://push.example/admin', keys: { p256dh: 'k', auth: 'a' } } };
    await T.login(em, 'test1234');
    const id = await T.submitLeave({
      type: 'personal', startAt: new Date(2026, 11, 10, 9), endAt: new Date(2026, 11, 10, 12), hours: 3
    });
    const to = Object.values(store.notices).map((n) => n.email).sort();
    assert.deepEqual(to, ['admin', 'cjp@ps-taiwan.org', 'stats']);
    assert.equal(fetches.length, 1, '秘書長的推播在回報成功前就送出');
    assert.match(fetches[0].tag, /^leave-/, '假單通知每則 tag 不同，不會互相蓋掉');

    // 撤回待審假單：秘書長、檢視者、同事都會知道
    await T.cancelLeave(id);
    const titles = Object.values(store.notices).map((n) => n.title);
    assert.ok(titles.includes('請假申請已撤回'));
    assert.ok(titles.includes('同事撤回請假'));
  }

  /* ---- 8. 申請撤銷已核准的假單會通知秘書長 ---- */
  {
    const { T, store, TS } = load();
    const em = 'office@ps-taiwan.org';
    store.accounts = { [em]: { name: '甲', term: 1, active: true, pwHash: H('test1234') } };
    store.leaveRequests = { L1: { email: em, name: '甲', term: 1, type: 'annual', hours: 7, status: 'approved',
      startAt: TS.fromDate(new Date(2026, 11, 20, 9)), endAt: TS.fromDate(new Date(2026, 11, 20, 17)) } };
    await T.login(em, 'test1234');
    await T.requestCancel('L1', '計畫改變');
    const n = Object.values(store.notices).find((x) => x.email === 'admin');
    assert.ok(n && n.title === '有撤銷申請');
  }

  /* ---- 9. 週末核派：滿 4 小時一律算 7 × 2 = 14 小時；不到 4 小時、平日仍加倍 ---- */
  {
    const { T, store, TS } = load();
    const cases = [
      // [時數, 週末?, 預期補休入帳]
      [3, true, 6], [3.5, true, 7], [4, true, 14], [5, true, 14], [6.5, true, 14], [7, true, 14],
      [2, false, 4], [4, false, 8]
    ];
    for (const [h, off, want] of cases) {
      assert.equal(h + T.dispatchBonus(h, off), want, `${off ? '週末' : '平日'} ${h} 小時`);
    }
    // 走一次完整審核：週末 5 小時核派 → 補休 +14
    const em = 'office@ps-taiwan.org';
    store.accounts = { [em]: { name: '甲', term: 1, active: true } };
    store.balances = { [em]: { compCurrent: 2 } };
    store.overtimeRequests = { O1: { email: em, name: '甲', term: 1, hours: 5, isWeekend: true, status: 'pending',
      date: TS.fromDate(new Date(2026, 11, 12)) } };
    T.adminLogin('0423');
    await T.reviewOvertime('O1', 'approved', '', { isDispatch: true });
    assert.equal(store.overtimeRequests.O1.bonusHours, 9);
    assert.equal(store.balances[em].compCurrent, 16);
    // 沒勾核派就照實際時數
    store.overtimeRequests.O2 = { email: em, name: '甲', term: 1, hours: 5, isWeekend: true, status: 'pending',
      date: TS.fromDate(new Date(2026, 11, 13)) };
    await T.reviewOvertime('O2', 'approved', '', { isDispatch: false });
    assert.equal(store.balances[em].compCurrent, 21);
  }

  console.log('bugfix 2026-12 tests passed');
})().catch((e) => { console.error(e); process.exit(1); });
