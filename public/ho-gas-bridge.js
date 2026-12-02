/* =============================================================================
 * THE HANDOVER — GAS API KÖPRÜSÜ (Vercel ön yüz → Google Apps Script arka uç)
 * =============================================================================
 * Eski GAS Index.html içindeki HO-SYNC köprüsünün fetch sürümü.
 * window.HO_GAS nesnesi ve yöntem imzaları eskisiyle BİREBİR aynıdır; uygulama
 * kodunda (hasServer / pushMutation / syncFromServer) değişiklik gerekmez.
 *
 * Etkinleşme koşulu: bu cihazda baglanti.html ile kaydedilmiş
 *   localStorage 'hogas_url'  (Web App /exec adresi)
 *   localStorage 'hogas_key'  (Script Properties > API_KEY)
 * İkisinden biri yoksa köprü kurulmaz → uygulama yerel/demo modda çalışır.
 * Bu iki anahtar 'ho_' önekli DEĞİLDİR: AppState.json'a asla gönderilmez.
 *
 * Yükleme: uygulama HTML'inin <head> bölümünde, uygulama betiklerinden ÖNCE:
 *   <script src="/ho-gas-bridge.js"></script>
 * ============================================================================= */
(function () {
  'use strict';
  var URL_KEY = 'hogas_url', API_KEY = 'hogas_key';
  var url = '', key = '';
  try { url = localStorage.getItem(URL_KEY) || ''; key = localStorage.getItem(API_KEY) || ''; } catch (e) { return; }
  if (!url || !key) return;

  /* Uzun süren uçlar: Apps Script tek çalıştırma sınırına yakın bekleme */
  var LONG_FNS = { aiGenerate: 1, generateFinalReportUI: 1, refreshSelectedReportsUI: 1, startNewPeriodUI: 1, bulkAddEntriesUI: 1 };
  var TIMEOUT_SHORT = 90000, TIMEOUT_LONG = 360000;

  function gsCall(fnName) {
    var args = Array.prototype.slice.call(arguments, 1);
    var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, LONG_FNS[fnName] ? TIMEOUT_LONG : TIMEOUT_SHORT) : null;
    return fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ key: key, fn: fnName, args: args }),
      redirect: 'follow',
      cache: 'no-store',
      signal: ctrl ? ctrl.signal : undefined
    }).then(function (r) {
      if (!r.ok) throw new Error('Sunucu HTTP ' + r.status);
      return r.text();
    }).then(function (txt) {
      var res;
      try { res = JSON.parse(txt); } catch (e) { throw new Error('Sunucu yanıtı okunamadı (JSON değil) — Web App erişimi "Anyone" mi?'); }
      if (!res || res.status !== 'ok') throw new Error((res && res.message) || 'Sunucu hatası');
      return res.data;
    }, function (e) {
      if (e && e.name === 'AbortError') throw new Error('Sunucu zaman aşımı (' + fnName + ')');
      throw new Error((e && e.message) || 'Ağ hatası — sunucuya ulaşılamadı');
    }).then(function (d) { if (timer) clearTimeout(timer); return d; },
            function (e) { if (timer) clearTimeout(timer); throw e; });
  }

  /* ---- Paylaşılan durum senkronu (AppState.json) — eski köprüyle aynı kurallar ---- */
  var PREFIX = 'ho_', SYNC_TS_KEY = 'ho_sync_ts', RELOAD_GUARD = 'ho_sync_reloaded';
  var NO_SYNC = { 'ho_sync_ts': 1, 'ho_active_instance': 1, 'ho_authed': 1, 'ho_current_user': 1, 'ho_closed_periods': 1, 'ho_reopened_periods': 1 };
  var pushTimer = null, origSet = Storage.prototype.setItem, origRemove = Storage.prototype.removeItem;
  function isSynced(k) { return !!k && k.indexOf(PREFIX) === 0 && !NO_SYNC[k]; }
  function collectState() { var o = {}; for (var i = 0; i < localStorage.length; i++) { var k = localStorage.key(i); if (isSynced(k)) o[k] = localStorage.getItem(k); } return o; }
  function schedulePush() {
    if (pushTimer) clearTimeout(pushTimer);
    pushTimer = setTimeout(function () {
      var ts = Date.now();
      origSet.call(localStorage, SYNC_TS_KEY, String(ts));
      gsCall('saveClientState', JSON.stringify({ ts: ts, state: collectState() }))
        .catch(function (e) { console.warn('[HO-SYNC] push:', e && e.message); });
    }, 1500);
  }
  Storage.prototype.setItem = function (k, v) { origSet.apply(this, arguments); if (this === window.localStorage && isSynced(k)) schedulePush(); };
  Storage.prototype.removeItem = function (k) { origRemove.apply(this, arguments); if (this === window.localStorage && isSynced(k)) schedulePush(); };

  gsCall('getClientState').then(function (payload) {
    if (!payload) return;
    var data = JSON.parse(payload);
    if (!data || !data.state || typeof data.ts !== 'number') return;
    var localTs = parseInt(localStorage.getItem(SYNC_TS_KEY) || '0', 10);
    if (data.ts <= localTs) return;
    var changed = false;
    Object.keys(data.state).filter(isSynced).forEach(function (k) {
      if (localStorage.getItem(k) !== data.state[k]) { origSet.call(localStorage, k, data.state[k]); changed = true; }
    });
    origSet.call(localStorage, SYNC_TS_KEY, String(data.ts));
    if (changed && !sessionStorage.getItem(RELOAD_GUARD)) { sessionStorage.setItem(RELOAD_GUARD, '1'); location.reload(); }
  }).catch(function (e) { console.warn('[HO-SYNC] pull:', e && e.message); });
  setTimeout(function () { try { sessionStorage.removeItem(RELOAD_GUARD); } catch (e) {} }, 8000);

  /* ---- Uygulamanın kullandığı API (eski köprüyle aynı imzalar) ---- */
  window.HO_GAS = {
    call: gsCall,
    aiGenerate: function (engine, prompt) { return gsCall('aiGenerate', engine, prompt); },
    generateFinalReport: function (engine, userName, userPrompt, format, catNames) { return gsCall('generateFinalReportUI', engine, userName, userPrompt || '', format || 'docx', catNames || null); },
    listReports: function (userName) { return gsCall('listReportsUI', userName); },
    refreshReports: function (engines, userName) { return gsCall('refreshSelectedReportsUI', engines, userName); },
    deleteReports: function (fileIds) { return gsCall('deleteReportsUI', fileIds); },
    listPeriods: function () { return gsCall('listPeriodsUI'); },
    renamePeriod: function (k, label) { return gsCall('renamePeriodUI', k, label); },
    updatePeriod: function (k, patch) { return gsCall('updatePeriodUI', k, patch); },
    deletePeriod: function (k, alsoTrashFolder) { return gsCall('deletePeriodUI', k, !!alsoTrashFolder); },
    startNewPeriod: function (label, days, opts) { return gsCall('startNewPeriodUI', label, days, opts || null); },
    closePeriod: function (k, user) { return gsCall('closePeriodUI', k, user); },
    reopenPeriod: function (k, user) { return gsCall('reopenPeriodUI', k, user); },
    reassignPeriodEntries: function (fromKey, toKey, user) { return gsCall('reassignPeriodEntries', fromKey, toKey, user); },
    countPeriodEntries: function (k, targetKey) { return gsCall('countPeriodEntriesUI', k, targetKey || ''); },
    dashboard: function () { return gsCall('getDashboardData'); },
    categoryEntries: function (catId) { return gsCall('getCategoryEntries', catId); },
    addEntry: function (catId, title, desc, files, ctx) { return gsCall('addEntryUI', catId, title, desc, files || [], ctx || {}); },
    updateEntry: function (id, patch, periodKey) { return gsCall('updateEntryUI', id, patch, periodKey || ''); },
    deleteEntry: function (id, periodKey) { return gsCall('deleteEntryUI', id, periodKey || ''); },
    deleteEntries: function (ids, periodKey) { return gsCall('deleteEntriesUI', ids, periodKey || ''); },
    setEntriesArchived: function (ids, on, periodKey, user, preStatus) { return gsCall('setEntriesArchivedUI', ids, !!on, periodKey || '', user || '', preStatus || {}); },
    setEntriesDeleted: function (ids, on, periodKey, user) { return gsCall('setEntriesDeletedUI', ids, !!on, periodKey || '', user || ''); },
    purgeEntries: function (ids, periodKey, user) { return gsCall('purgeEntriesUI', ids, periodKey || '', user || ''); },
    addRevision: function (kayitId, periodKey, rev) { return gsCall('addRevisionUI', kayitId, periodKey || '', rev || {}); },
    editRevision: function (revId, kayitId, periodKey, text) { return gsCall('editRevisionUI', revId, kayitId, periodKey || '', text || ''); },
    deleteRevision: function (revId, kayitId, periodKey, user) { return gsCall('deleteRevisionUI', revId, kayitId, periodKey || '', user || ''); },
    deleteEntriesByUser: function (userName) { return gsCall('deleteEntriesByUserUI', userName); },
    updateEntriesStatus: function (ids, status, periodKey) { return gsCall('updateEntriesStatusUI', ids, status, periodKey || ''); },
    updateEntriesCategory: function (ids, catId, periodKey) { return gsCall('updateEntriesCategoryUI', ids, catId, periodKey || ''); },
    updateEntriesPriority: function (ids, prio, periodKey) { return gsCall('updateEntriesPriorityUI', ids, prio, periodKey || ''); },
    updateEntriesPerson: function (ids, person, periodKey) { return gsCall('updateEntriesPersonUI', ids, person || '', periodKey || ''); },
    bulkAddEntries: function (items, periodKey, user) { return gsCall('bulkAddEntriesUI', items || [], periodKey || '', user || ''); },
    takeOverEntry: function (id, periodKey, owner) { return gsCall('takeOverEntryUI', id, periodKey || '', owner || ''); },
    setFinalReport: function (periodKey, reportId, user) { return gsCall('setFinalReportUI', periodKey || '', reportId || '', user || ''); },
    reorderEntries: function (catId, ids, periodKey) { return gsCall('reorderEntriesUI', catId, ids, periodKey || ''); },
    saveRoutedAttachment: function (userName, categoryName, status, fileName, mimeType, base64) { return gsCall('saveRoutedAttachmentUI', userName, categoryName, status, fileName, mimeType, base64); },
    reRouteAttachment: function (fileId, userName, categoryName, newStatus) { return gsCall('reRouteAttachmentOnStatusUI', fileId, userName, categoryName, newStatus); },
    listCommonNotes: function () { return gsCall('listCommonPendingNotesUI'); }
  };
})();
