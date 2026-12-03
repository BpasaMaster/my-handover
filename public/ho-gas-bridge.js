/* =============================================================================
 * THE HANDOVER — GAS API KÖPRÜSÜ (sunucu-taraflı vekil üzerinden)
 * =============================================================================
 * Köprü, Vercel'in kendi sunucu fonksiyonunu (/api/gas) çağırır. API anahtarı ve
 * GAS URL'si Vercel ortam değişkenlerinde tutulur; istemci bunları ne görür ne
 * saklar. Cihaz başına kurulum gerekmez.
 *
 * Uygulama kodunda değişiklik gerekmez; window.HO_GAS metod imzaları aynıdır.
 *
 * ---------------------------------------------------------------------------
 * PAYLAŞILAN DURUM SENKRONU — ANAHTAR BAZLI BİRLEŞTİRME (v2)
 * ---------------------------------------------------------------------------
 * v1'deki iki hata düzeltildi:
 *
 *  (1) ho_sync_ts, gönderim BAŞARILI OLMADAN yerelde ileri alınıyordu. Gönderim
 *      başarısız olduğunda yerel damga sunucununkinden ileri kalıyor, bir daha
 *      ASLA çekme yapılmıyordu — cihaz kalıcı olarak yalnızlaşıyordu.
 *      Şimdi: damga yalnızca sunucu onayından sonra yazılır.
 *
 *  (2) Tüm durum tek blok halinde "son yazan kazanır" mantığıyla gönderiliyordu.
 *      A cihazı gönderince B cihazının anahtarları (ör. ho_todo) siliniyordu.
 *      Şimdi: her anahtarın kendi değişim damgası var (hogas_keyts, cihaza özel,
 *      ho_ öneki YOK → kendisi senkronlanmaz). Çekmede ve sunucu birleştirmesinde
 *      anahtar bazında daha yeni olan kazanır. Bir cihaz artık diğerinin daha
 *      yeni verisini silemez.
 *
 *  Ek: Gönderilemeyen değişiklikler kuyrukta kalır; üstel geri çekilmeyle,
 *  ağ geri geldiğinde (online) ve sekme öne alındığında yeniden denenir.
 *  Silinen anahtarlar mezar taşı (tombstone) ile bildirilir ki silme de yayılsın.
 * ============================================================================= */
(function () {
  'use strict';

  var ENDPOINT = '/api/gas';
  var LONG_FNS = { aiGenerate: 1, generateFinalReportUI: 1, refreshSelectedReportsUI: 1, startNewPeriodUI: 1, bulkAddEntriesUI: 1 };
  var TIMEOUT_SHORT = 90000, TIMEOUT_LONG = 360000;

  function gsCall(fnName) {
    var args = Array.prototype.slice.call(arguments, 1);
    var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, LONG_FNS[fnName] ? TIMEOUT_LONG : TIMEOUT_SHORT) : null;
    return fetch(ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fn: fnName, args: args }),
      cache: 'no-store',
      signal: ctrl ? ctrl.signal : undefined
    }).then(function (r) {
      return r.text().then(function (txt) {
        var res;
        try { res = JSON.parse(txt); } catch (e) { throw new Error('Sunucu yanıtı okunamadı (JSON değil)'); }
        if (!res || res.status !== 'ok') throw new Error((res && res.message) || 'Sunucu hatası');
        return res.data;
      });
    }, function (e) {
      if (e && e.name === 'AbortError') throw new Error('Sunucu zaman aşımı (' + fnName + ')');
      throw new Error((e && e.message) || 'Ağ hatası — sunucuya ulaşılamadı');
    }).then(function (d) { if (timer) clearTimeout(timer); return d; },
            function (e) { if (timer) clearTimeout(timer); throw e; });
  }

  /* ========================= DURUM SENKRONU ========================= */

  var PREFIX = 'ho_';
  var SYNC_TS_KEY = 'ho_sync_ts';           // en son BAŞARIYLA uzlaşılan sunucu damgası
  var RELOAD_GUARD = 'ho_sync_reloaded';
  // Cihaza özel defterler — ho_ öneki YOK, bu yüzden hiçbir zaman senkronlanmazlar.
  var KEYTS_KEY = 'hogas_keyts';            // { anahtar: yerel değişim ms }
  var TOMB_KEY = 'hogas_tombs';             // { anahtar: silinme ms }

  // Cihaza/sekmeye özel anahtarlar asla paylaşılmaz.
  var NO_SYNC = {
    'ho_sync_ts': 1, 'ho_active_instance': 1, 'ho_authed': 1, 'ho_current_user': 1,
    'ho_closed_periods': 1, 'ho_reopened_periods': 1,
    // GAS-3: hangi dosyanin SECILI oldugu cihaza ozel bir tercihtir, paylasilmaz.
    'ho_active_crew_pdf': 1, 'ho_active_vessel_pdf': 1
  };

  var origSet = Storage.prototype.setItem;
  var origRemove = Storage.prototype.removeItem;
  var pushTimer = null, retryTimer = null, retryDelay = 0, pushing = false, pullDone = false;

  function isSynced(k) { return !!k && k.indexOf(PREFIX) === 0 && !NO_SYNC[k]; }

  function readJson(k, fallback) {
    try { var v = origGet(k); return v ? (JSON.parse(v) || fallback) : fallback; }
    catch (e) { return fallback; }
  }
  function origGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function writeJson(k, obj) { try { origSet.call(localStorage, k, JSON.stringify(obj)); } catch (e) {} }

  function loadKeyTs() { return readJson(KEYTS_KEY, {}); }
  function loadTombs() { return readJson(TOMB_KEY, {}); }

  /** Bir anahtarın yerel değişim damgasını kaydet (silinmişse mezar taşı). */
  function markKey(k, removed) {
    var now = Date.now();
    var kt = loadKeyTs(), tb = loadTombs();
    if (removed) { delete kt[k]; tb[k] = now; }
    else { kt[k] = now; delete tb[k]; }
    writeJson(KEYTS_KEY, kt);
    writeJson(TOMB_KEY, tb);
  }

  function collectState() {
    var o = {};
    for (var i = 0; i < localStorage.length; i++) {
      var k = localStorage.key(i);
      if (isSynced(k)) o[k] = localStorage.getItem(k);
    }
    return o;
  }

  /** Gönderimi 1,5 sn geciktirerek sıraya al (ardışık yazmalar tek istekte toplanır). */
  function schedulePush() {
    if (pushTimer) clearTimeout(pushTimer);
    pushTimer = setTimeout(flushPush, 1500);
  }

  /** Bekleyen değişiklikleri sunucuya gönder. Başarısız olursa kuyrukta tutar. */
  function flushPush() {
    if (pushing) { schedulePush(); return; }
    pushing = true;
    var state = collectState();
    var keyTs = loadKeyTs();
    var tombs = loadTombs();
    var payload = { ts: Date.now(), state: state, keyTs: keyTs, deleted: tombs };
    gsCall('saveClientState', JSON.stringify(payload))
      .then(function (res) {
        pushing = false;
        retryDelay = 0;
        // Damga YALNIZCA sunucu onayından sonra ilerler.
        if (res && typeof res.ts === 'number') origSet.call(localStorage, SYNC_TS_KEY, String(res.ts));
        // Sunucu birleştirilmiş durumu döndürürse yereli ona göre uzlaştır.
        if (res && res.state) mergeServerState(res.state, res.keyTs || {}, res.ts || 0);
        // Sunucu bizim gönderdiğimiz mezar taşlarını işledi → yerel defteri temizle.
        if (res && res.ok !== false) writeJson(TOMB_KEY, {});
      })
      .catch(function (e) {
        pushing = false;
        console.warn('[HO-SYNC] push başarısız, kuyrukta:', e && e.message);
        scheduleRetry();
      });
  }

  function scheduleRetry() {
    if (retryTimer) clearTimeout(retryTimer);
    retryDelay = retryDelay ? Math.min(retryDelay * 2, 60000) : 5000;
    retryTimer = setTimeout(flushPush, retryDelay);
  }


  /* =====================================================================
   * ÖĞE DÜZEYİNDE BİRLEŞTİRME (liste anahtarları)
   * ---------------------------------------------------------------------
   * Anahtar düzeyinde "son yazan kazanır", liste tutan anahtarlarda VERİ SİLER:
   * 10 görevi olan tarayıcı ile boş tarayıcı aynı sunucuya yazınca, boş olanın
   * damgası yeniyse 10 görev siliniyordu. Bu anahtarlarda artık iki taraf
   * KİMLİĞE GÖRE BİRLEŞTİRİLİR; hiçbir öğe karşı tarafta yok diye düşmez.
   * Aynı kimlik iki tarafta da varsa damgası yeni olan tarafın sürümü alınır.
   * Silme, kimliği 'ho_gone_ids' mezar taşına yazılarak yayılır.
   * ===================================================================== */
  var LIST_KEYS = { 'ho_todo': 1, 'ho_todo_trash': 1, 'ho_crew_files': 1, 'ho_vessel_files': 1, 'ho_added': 1, 'ho_added_reports': 1 };
  var MAP_OF_LISTS = { 'ho_revisions': 1 };
  var GONE_KEY = 'ho_gone_ids';          // { kimlik: silinme ms } — senkronlanır
  var GONE_TTL = 90 * 24 * 3600 * 1000;  // 90 gün sonra mezar taşı düşer

  function parseArr(v) { try { var x = JSON.parse(v); return Array.isArray(x) ? x : null; } catch (e) { return null; } }
  function parseObj(v) { try { var x = JSON.parse(v); return (x && typeof x === 'object' && !Array.isArray(x)) ? x : null; } catch (e) { return null; } }
  function idOf(x) { return (x && x.id != null && x.id !== '') ? String(x.id) : null; }
  function allHaveIds(a) { for (var i = 0; i < a.length; i++) if (!idOf(a[i])) return false; return true; }

  /** İki listeyi kimliğe göre birleştirir. Sıra: önce a'nın sırası, sonra yalnız b'de olanlar. */
  function unionById(a, b, aWins, gone) {
    var pick = {}, out = [], seen = {};
    (b || []).forEach(function (x) { var k = idOf(x); if (k) pick[k] = x; });
    (a || []).forEach(function (x) { var k = idOf(x); if (k && (aWins || !pick[k])) pick[k] = x; });
    function push(arr) {
      (arr || []).forEach(function (x) {
        var k = idOf(x);
        if (!k || seen[k]) return;
        if (gone && gone[k]) return;        // kalıcı silinmiş — diriltme
        seen[k] = 1; out.push(pick[k]);
      });
    }
    push(a); push(b);
    return out;
  }

  /** ho_revisions: { kayıtKimliği: [revizyon...] } — her iki düzeyde de birleşir. */
  function unionRevisions(a, b, aWins, gone) {
    var out = {}, keys = {};
    Object.keys(a || {}).forEach(function (k) { keys[k] = 1; });
    Object.keys(b || {}).forEach(function (k) { keys[k] = 1; });
    Object.keys(keys).forEach(function (k) {
      var la = (a && a[k]) || [], lb = (b && b[k]) || [];
      if (!Array.isArray(la) || !Array.isArray(lb)) { out[k] = aWins ? (la.length ? la : lb) : (lb.length ? lb : la); return; }
      if (!allHaveIds(la) || !allHaveIds(lb)) { out[k] = aWins ? la : lb; return; }
      out[k] = unionById(la, lb, aWins, gone);
    });
    return out;
  }

  /** Birleşmiş değeri JSON olarak döndürür; birleştirilemiyorsa null (çağıran eski yola düşer). */
  function smartMerge(k, localVal, serverVal, localNewer, gone) {
    if (MAP_OF_LISTS[k]) {
      var la = parseObj(localVal) || {}, sa = parseObj(serverVal) || {};
      if (localVal != null && !parseObj(localVal)) return null;
      if (serverVal != null && !parseObj(serverVal)) return null;
      return JSON.stringify(unionRevisions(la, sa, localNewer, gone));
    }
    var l = localVal == null ? [] : parseArr(localVal);
    var sv = serverVal == null ? [] : parseArr(serverVal);
    if (l === null || sv === null) return null;                 // dizi değil → eski yol
    if (!allHaveIds(l) || !allHaveIds(sv)) return null;         // kimliksiz öğe → eski yol
    return JSON.stringify(unionById(l, sv, localNewer, gone));
  }

  function pruneGone(g) {
    var cut = Date.now() - GONE_TTL, out = {};
    Object.keys(g || {}).forEach(function (k) { if (Number(g[k]) > cut) out[k] = g[k]; });
    return out;
  }
  function mergeGone(a, b) {
    var out = {};
    [a || {}, b || {}].forEach(function (m) {
      Object.keys(m).forEach(function (k) { out[k] = Math.max(Number(out[k] || 0), Number(m[k] || 0)); });
    });
    return pruneGone(out);
  }

  /**
   * Bir görev ho_todo'dan da ho_todo_trash'ten de çıktıysa KALICI silinmiştir
   * ("Çöpü Boşalt"). Kimliği mezar taşına yazılır ki birleştirme onu geri getirmesin.
   */
  function trackGone(k, prevVal, nextVal) {
    if (k !== 'ho_todo' && k !== 'ho_todo_trash') return;
    var before = parseArr(prevVal), after = parseArr(nextVal);
    if (!before || !after) return;
    var other = k === 'ho_todo' ? 'ho_todo_trash' : 'ho_todo';
    var still = {};
    after.forEach(function (x) { var id = idOf(x); if (id) still[id] = 1; });
    (parseArr(localStorage.getItem(other)) || []).forEach(function (x) { var id = idOf(x); if (id) still[id] = 1; });
    var gone = parseObj(origGet(GONE_KEY)) || {}, now = Date.now(), dirty = false;
    before.forEach(function (x) { var id = idOf(x); if (id && !still[id] && !gone[id]) { gone[id] = now; dirty = true; } });
    if (dirty) { origSet.call(localStorage, GONE_KEY, JSON.stringify(pruneGone(gone))); markKey(GONE_KEY, false); }
  }

  /**
   * Sunucu durumunu anahtar bazında yerele uygula.
   * Yalnızca sunucudaki anahtar YERELDEN DAHA YENİ ise üzerine yazılır; böylece
   * bu cihazın henüz gönderilmemiş yeni verisi silinmez.
   */
  function mergeServerState(serverState, serverKeyTs, serverTs) {
    var localKeyTs = loadKeyTs();
    var tombs = loadTombs();
    var changed = false, needPush = false;

    // Mezar taşları iki taraftan birleşir; silinmiş kimlikler hiçbir listede dirilmez.
    var gone = mergeGone(parseObj(origGet(GONE_KEY)), parseObj(serverState[GONE_KEY]));
    var goneStr = JSON.stringify(gone);
    if (goneStr !== origGet(GONE_KEY)) {
      origSet.call(localStorage, GONE_KEY, goneStr);
      localKeyTs[GONE_KEY] = Date.now();
      if (goneStr !== (serverState[GONE_KEY] || '')) needPush = true;
    }

    // Sunucudaki anahtarlar + yerelde olup sunucuda olmayan LİSTE anahtarları
    var keys = {};
    Object.keys(serverState).forEach(function (k) { if (isSynced(k)) keys[k] = 1; });
    Object.keys(localKeyTs).forEach(function (k) { if (isSynced(k) && (LIST_KEYS[k] || MAP_OF_LISTS[k])) keys[k] = 1; });

    Object.keys(keys).forEach(function (k) {
      if (k === GONE_KEY) return;
      var sVal = Object.prototype.hasOwnProperty.call(serverState, k) ? serverState[k] : null;
      var lVal = localStorage.getItem(k);
      var sTs = Number(serverKeyTs[k] || serverTs || 0);
      var lTs = Number(localKeyTs[k] || 0);
      var tTs = Number(tombs[k] || 0);
      if (tTs >= sTs && tTs >= lTs) return;   // yerelde silinmiş, iki taraftan da yeni

      if (LIST_KEYS[k] || MAP_OF_LISTS[k]) {
        var merged = smartMerge(k, lVal, sVal, lTs >= sTs, gone);
        if (merged !== null) {
          if (merged !== lVal) { origSet.call(localStorage, k, merged); changed = true; }
          if (merged !== sVal) { localKeyTs[k] = Date.now(); needPush = true; }   // birleşim sunucuya da gitsin
          else { localKeyTs[k] = Math.max(lTs, sTs); }
          return;
        }
        // birleştirilemedi (beklenmeyen biçim) → aşağıdaki eski yola düş
      }

      if (sVal == null) return;
      if (lTs >= sTs) return;                 // yerel daha yeni → koru
      if (lVal === sVal) return;
      origSet.call(localStorage, k, sVal);
      localKeyTs[k] = sTs;
      changed = true;
    });

    writeJson(KEYTS_KEY, localKeyTs);
    if (needPush) schedulePush();
    return changed;
  }

  /**
   * GEÇİŞ (v1 → v2): Bu cihazda daha önce anahtar damgası tutulmamışsa, yereldeki
   * mevcut veriyi damgasız bırakmak onu sunucuya KAYBETTİRİR (damgasız anahtar
   * her zaman kaybeder). Bu yüzden ilk çalıştırmada: sunucudakinden FARKLI olan
   * her yerel anahtar "az önce değişmiş" sayılır ve yukarı gönderilir; aynı olan
   * anahtarlar sunucu damgasını alır. Böylece v1'in blok yazmasıyla sunucudan
   * silinmiş ama cihazda duran veriler (ör. ho_todo) geri kazanılır.
   */
  function seedKeyTs(serverState, serverKeyTs, serverTs) {
    var kt = {}, now = Date.now(), i, k, sv, lv;
    for (i = 0; i < localStorage.length; i++) {
      k = localStorage.key(i);
      if (!isSynced(k)) continue;
      sv = Object.prototype.hasOwnProperty.call(serverState, k) ? serverState[k] : null;
      lv = localStorage.getItem(k);
      if (LIST_KEYS[k] || MAP_OF_LISTS[k]) { kt[k] = Number(serverKeyTs[k] || serverTs || 0); continue; } // birleşme halleder
      if (sv === null || sv !== lv) kt[k] = now;                            // yerelde farklı → yerel kazanır
      else kt[k] = Number(serverKeyTs[k] || serverTs || 0);                 // aynı → sunucu damgası
    }
    writeJson(KEYTS_KEY, kt);
    writeJson(TOMB_KEY, {});
    console.info('[HO-SYNC] v2 geçişi: ' + Object.keys(kt).length + ' anahtar damgalandı');
  }

  /* ---------------------------------------------------------------------------
   * DÜZENLİ OTOMATİK YENİLEME
   * -------------------------------------------------------------------------
   * Çekme eskiden YALNIZCA sayfa açılışında yapılıyordu: bir cihazda yapılan
   * değişiklik, diğer cihaz sayfayı yenileyene kadar görünmüyordu.
   *
   * Paylaşılan durum (görevler, kullanıcılar, kategoriler, ayarlar) React'e
   * açılışta okunduğu için uygulanması sayfa yenilemesi ister. Kullanıcı yazarken
   * yenilemek yazılanı kaybettirir; bu yüzden yenileme yalnızca kullanıcı boştayken
   * yapılır, meşgulse ekranın altında "yenile" düğmesi belirir ve boşalınca uygulanır.
   *
   * Sheet kayıtları (girdiler/raporlar) React durumunda tutulduğu için uygulamanın
   * kendi syncFromServer'ı ile SAYFA YENİLENMEDEN tazelenir (window.__HO_REFRESH).
   *
   * Aralık uyarlanabilir: Apps Script tüketici hesabında günlük çalıştırma süresi
   * 90 dakikayla sınırlı. Açık ama kullanılmayan bir sekmenin kotayı tüketmemesi için
   * etkin çalışmada 90 sn, boştayken 5 dk; sekme arkadayken durur.
   * ------------------------------------------------------------------------- */
  var AUTO_ACTIVE_MS = 90000, AUTO_IDLE_MS = 300000, IDLE_AFTER_MS = 20000, ACTIVE_WINDOW_MS = 300000;
  var lastTouch = Date.now(), pendingReload = false, chipEl = null, autoTimer = null;

  ['keydown', 'pointerdown', 'wheel'].forEach(function (ev) {
    window.addEventListener(ev, function () { lastTouch = Date.now(); }, true);
  });

  /** Kullanıcı şu an bir şeye yazıyor ya da az önce dokundu mu? */
  function userBusy() {
    var el = document.activeElement;
    if (el && (/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) || el.isContentEditable)) return true;
    return (Date.now() - lastTouch) < IDLE_AFTER_MS;
  }

  function showChip() {
    if (chipEl) return;
    chipEl = document.createElement('div');
    chipEl.textContent = '↻ Yeni veri geldi — yenile';
    chipEl.setAttribute('role', 'button');
    chipEl.setAttribute('tabindex', '0');
    chipEl.style.cssText = 'position:fixed;left:50%;transform:translateX(-50%);bottom:18px;z-index:2147483000;' +
      'background:#1d4ed8;color:#fff;font:600 13px/1 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;' +
      'padding:10px 16px;border-radius:999px;box-shadow:0 4px 14px rgba(0,0,0,.25);cursor:pointer;';
    var go = function () { pendingReload = false; location.reload(); };
    chipEl.onclick = go;
    chipEl.onkeydown = function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go(); } };
    (document.body || document.documentElement).appendChild(chipEl);
  }
  function hideChip() { if (chipEl && chipEl.parentNode) chipEl.parentNode.removeChild(chipEl); chipEl = null; }

  /** Bekleyen yenilemeyi güvenli ana kadar ertele. */
  function applyWhenSafe() {
    if (!pendingReload) return;
    if (userBusy()) { showChip(); setTimeout(applyWhenSafe, 8000); return; }
    pendingReload = false; hideChip(); location.reload();
  }

  function scheduleAuto() {
    if (autoTimer) clearTimeout(autoTimer);
    var active = (Date.now() - lastTouch) < ACTIVE_WINDOW_MS;
    autoTimer = setTimeout(autoTick, active ? AUTO_ACTIVE_MS : AUTO_IDLE_MS);
  }

  function autoTick() {
    if (document.visibilityState !== 'visible') { scheduleAuto(); return; }  // arka sekme kotayı yemesin
    pullOnce(true);
    // Sheet kayıtları: uygulamanın kendi senkronu, sayfa yenilemeden
    if (typeof window.__HO_REFRESH === 'function') { try { window.__HO_REFRESH(); } catch (e) {} }
    scheduleAuto();
  }

  /** Açılışta sunucudan çek ve birleştir. auto=true ise yenileme ertelenebilir. */
  function pullOnce(auto) {
    var firstRun = origGet(KEYTS_KEY) === null;
    return gsCall('getClientState').then(function (payload) {
      if (!payload) return;
      var data = typeof payload === 'string' ? JSON.parse(payload) : payload;
      if (!data || !data.state) return;
      if (firstRun) seedKeyTs(data.state, data.keyTs || {}, Number(data.ts) || 0);
      var changed = mergeServerState(data.state, data.keyTs || {}, Number(data.ts) || 0);
      origSet.call(localStorage, SYNC_TS_KEY, String(Number(data.ts) || 0));
      pullDone = true;
      // Bekleyen yerel değişiklik varsa hemen gönder (geçişte kurtarılan veriler dahil).
      if (firstRun || Object.keys(loadTombs()).length || hasUnsentKeys(data.keyTs || {}, Number(data.ts) || 0)) schedulePush();
      if (!changed) return;
      if (auto) { pendingReload = true; applyWhenSafe(); return; }   // düzenli yenileme: güvenli ana ertele
      if (!sessionStorage.getItem(RELOAD_GUARD)) {                   // açılış çekmesi: hemen uygula
        sessionStorage.setItem(RELOAD_GUARD, '1');
        location.reload();
      }
    }).catch(function (e) {
      console.warn('[HO-SYNC] pull:', e && e.message);
      // Çekme başarısızsa damgaya DOKUNMA; bir sonraki denemede yine çekilsin.
      setTimeout(pullOnce, 15000);
    });
  }

  function hasUnsentKeys(serverKeyTs, serverTs) {
    var kt = loadKeyTs(), k;
    for (k in kt) {
      if (!Object.prototype.hasOwnProperty.call(kt, k)) continue;
      if (Number(kt[k]) > Number(serverKeyTs[k] || serverTs || 0)) return true;
    }
    return false;
  }

  /* ---- localStorage kancaları ---- */
  Storage.prototype.setItem = function (k, v) {
    var prev = (this === window.localStorage && isSynced(k)) ? this.getItem(k) : null;
    origSet.apply(this, arguments);
    if (this === window.localStorage && isSynced(k)) {
      if (k === 'ho_todo' || k === 'ho_todo_trash') trackGone(k, prev, String(v));
      markKey(k, false); schedulePush();
    }
  };
  Storage.prototype.removeItem = function (k) {
    origRemove.apply(this, arguments);
    if (this === window.localStorage && isSynced(k)) { markKey(k, true); schedulePush(); }
  };

  /* ---- Açılış + yeniden deneme tetikleyicileri ---- */
  pullOnce();
  setTimeout(function () { try { sessionStorage.removeItem(RELOAD_GUARD); } catch (e) {} }, 8000);

  window.addEventListener('online', function () { retryDelay = 0; flushPush(); if (!pullDone) pullOnce(); });
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState !== 'visible') return;
    lastTouch = Date.now();
    if (Object.keys(loadTombs()).length || retryTimer) { retryDelay = 0; flushPush(); }
    pullOnce(true);                                                  // sekmeye dönünce hemen tazele
    if (typeof window.__HO_REFRESH === 'function') { try { window.__HO_REFRESH(); } catch (e) {} }
    scheduleAuto();
  });
  scheduleAuto();
  // Sekme kapanırken bekleyen gönderimi son bir kez dene (tarayıcı izin verirse).
  window.addEventListener('pagehide', function () {
    if (!pushTimer && !retryTimer) return;
    try {
      var body = JSON.stringify({ fn: 'saveClientState', args: [JSON.stringify({ ts: Date.now(), state: collectState(), keyTs: loadKeyTs(), deleted: loadTombs() })] });
      navigator.sendBeacon(ENDPOINT, new Blob([body], { type: 'application/json' }));
    } catch (e) {}
  });

  /** Uygulamanın elle senkron tetiklemesi için (isteğe bağlı). */
  window.HO_SYNC = { push: function () { retryDelay = 0; flushPush(); }, pull: pullOnce, auto: autoTick };

  /* ---- Uygulamanın kullandığı API (imzalar değişmedi) ---- */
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
    listCommonNotes: function () { return gsCall('listCommonPendingNotesUI'); },
    getAttachment: function (fileId) { return gsCall('getAttachmentUI', fileId); }
  };
})();
