/* ============================================================
 *  TPS 請假加班系統 — Service Worker
 *  背景待命的程式，負責在手機上顯示通知與 App 圖示角標。
 *  必須放在網站根目錄（跟 index.html 同一層）。
 * ============================================================ */

var BADGE_CACHE = 'tps-badge';
var BADGE_URL = './__tps_badge__';

self.addEventListener('install',  () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

/* 角標數字存在 Cache 裡：收到推播 +1，打開 App 時頁面會寫入正確的未讀數。 */
async function bumpBadge() {
  if (!self.navigator || !self.navigator.setAppBadge) return;
  try {
    const cache = await caches.open(BADGE_CACHE);
    const old = await cache.match(BADGE_URL);
    const n = (old ? parseInt(await old.text(), 10) || 0 : 0) + 1;
    await cache.put(BADGE_URL, new Response(String(n)));
    await self.navigator.setAppBadge(n);
  } catch (e) {}
}

self.addEventListener('push', (event) => {
  let data = { title: '請假加班系統', body: '', url: 'index.html', tag: 'tps' };
  try {
    if (event.data) data = Object.assign(data, event.data.json());
  } catch (e) {
    if (event.data) data.body = event.data.text();
  }

  const page = String(data.url || 'index.html');
  const icon = page.includes('admin.html') ? 'icon-admin.png'
             : (page.includes('stats.html') ? 'icon-stats.png' : 'icon-192.png');
  const jobs = [self.registration.showNotification(data.title, {
    body:  data.body,
    icon:  icon,
    badge: icon,
    data:  { url: data.url },
    vibrate: [80, 40, 80],
    tag: data.tag,          // 同事動態同 tag 會互相取代；假單、審核每則 tag 不同
  })];
  // 「通知已開啟」的測試訊息不算未讀
  if (data.tag !== 'test') jobs.push(bumpBadge());
  event.waitUntil(Promise.all(jobs));
});

/* 手機系統有時會自己換掉推播訂閱。這裡先用同樣的設定重新訂閱，
   下次打開 App 時頁面會把新的訂閱存回資料庫（shared.js 的 syncPush）。 */
self.addEventListener('pushsubscriptionchange', (event) => {
  const opts = event.oldSubscription && event.oldSubscription.options;
  if (!opts || !opts.applicationServerKey) return;
  event.waitUntil(
    self.registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: opts.applicationServerKey
    }).catch(() => {})
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = (event.notification.data && event.notification.data.url) || 'index.html';
  event.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of all) {
      if ('focus' in c) {
        await c.focus();
        if ('navigate' in c) { try { await c.navigate(target); } catch (e) {} }
        return;
      }
    }
    if (self.clients.openWindow) await self.clients.openWindow(target);
  })());
});
