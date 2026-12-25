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
      // GAS-4: gorevler artik Sheet'te tutulur, AppState blogunda gonderilmez.
      if (isSynced(k) && !TODO_KEYS[k]) o[k] = localStorage.getItem(k);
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
    if (pendingTodoWrite()) scheduleTodoPush();     // GAS-4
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

  /* =====================================================================
   * GAS-4: GOREVLER SHEET UCUNDA
   * ---------------------------------------------------------------------
   * ho_todo / ho_todo_trash artik AppState.json blogunda degil, "Gorevler"
   * sekmesinde SATIR BAZINDA tutulur. Istemci kodu bunu bilmez: ayni
   * localStorage anahtarlarini okur/yazar, kopru arka planda Sheet ucuna
   * (listTodosUI / saveTodosUI) yonlendirir.
   *
   * Kazanc: iki cihaz FARKLI gorevleri degistirdiginde artik hicbir
   * carpisma olmaz — her gorev kendi satirindadir. Ayni gorevi ikisi de
   * degistirirse _ut damgasi yeni olan kazanir.
   * ===================================================================== */
  var TODO_KEYS = { 'ho_todo': 1, 'ho_todo_trash': 1 };
  var applyingTodos = false;     // kopru kendi yazarken damga/push kancasini sustur
  var todoSeeded = false;        // AppState'ten Sheet'e tek seferlik tasima yapildi mi
  var pushingTodos = false, todoPushPending = false;

  /**
   * Gorev listesine iki damga basar:
   *   _ut — ICERIK degisim zamani (cakismayi bu cozer)
   *   _so — listedeki SIRA (yeni gorev basa eklenir; sira kullanici icin anlamli)
   * Sira degisikligi _ut'yi YUKSELTMEZ: aksi halde listenin basina bir gorev
   * eklemek alttaki tum gorevleri "yeni degismis" yapar ve baska cihazin ayni
   * anda yaptigi metin duzenlemesini ezer.
   * @returns {string|null} degisen JSON, degisiklik yoksa null
   */
  function stampTodos(prevVal, nextVal) {
    var after = parseArr(nextVal);
    if (!after) return null;
    var before = parseArr(prevVal) || [];
    var prevById = {};
    before.forEach(function (x) { var id = idOf(x); if (id) prevById[id] = x; });
    var now = Date.now(), dirty = false;

    function bare(o) {
      var c = {};
      Object.keys(o || {}).forEach(function (kk) { if (kk !== '_ut' && kk !== '_so') c[kk] = o[kk]; });
      return JSON.stringify(c);
    }

    var out = after.map(function (x, i) {
      var id = idOf(x);
      if (!id) return x;
      var old = prevById[id];
      var c = {};
      Object.keys(x).forEach(function (kk) { c[kk] = x[kk]; });
      if (old && bare(old) === bare(x)) {
        // T40: ekran listesi damgalari bilmez (eski _ut tasir); buyuk olan korunur. Eskiden ikinci
        // yazma yeni damgayi geri aliyor, copten geri alinan gorev sunucuda yeniden cope donuyordu.
        c._ut = (x._ut == null && old._ut == null) ? now : Math.max(Number(x._ut || 0), Number(old._ut || 0));   // icerik ayni → damga korunur
      } else {
        c._ut = now;                                                           // yeni veya degismis
      }
      c._so = i;
      if (JSON.stringify(c) !== JSON.stringify(x)) dirty = true;
      return c;
    });
    return dirty ? JSON.stringify(out) : null;
  }

  /** Kopru kendi yazarken: damga basma, push tetikleme, mezar tasi uretme. */
  function applyTodoValue(k, json) {
    if (json === localStorage.getItem(k)) return false;
    applyingTodos = true;
    try { origSet.call(localStorage, k, json); } finally { applyingTodos = false; }
    var kt = loadKeyTs(); kt[k] = 0; writeJson(KEYTS_KEY, kt);
    return true;
  }

  /**
   * Sheet'ten gorevleri cek, yereldekiyle kimlige gore birlestir.
   * seedTodo/seedTrash: AppState'te kalmis eski degerler (tek seferlik tasima).
   * @returns {boolean} yerel degisti mi (sayfa yenilemesi gerekir mi)
   */
  function mergeTodos(server, seedTodo, seedTrash) {
    var gone = parseObj(origGet(GONE_KEY)) || {};

    var sTodos = Array.isArray(server && server.todos) ? server.todos : [];
    var sTrash = Array.isArray(server && server.trash) ? server.trash : [];
    var lTodos = parseArr(localStorage.getItem('ho_todo')) || [];
    var lTrash = parseArr(localStorage.getItem('ho_todo_trash')) || [];

    // Tek seferlik tasima: AppState'te kalmis eski gorevler de birlige katilir.
    if (!todoSeeded) {
      var sd = parseArr(seedTodo), st = parseArr(seedTrash);
      if (sd && sd.length) lTodos = unionById(lTodos, sd, true, gone);
      if (st && st.length) lTrash = unionById(lTrash, st, true, gone);
      // Tasima bittiginde eski anahtarlar AppState'ten kaldirilir (mezar tasiyla),
      // yoksa her sayfa acilisinda ayni eski veri yeniden tohum olarak okunur.
      if ((sd && sd.length) || (st && st.length)) {
        markKey('ho_todo', true); markKey('ho_todo_trash', true);
        schedulePush();
      }
    }
    todoSeeded = true;

    if (!allHaveIds(lTodos) || !allHaveIds(lTrash) ||
        !allHaveIds(sTodos) || !allHaveIds(sTrash)) return false;   // kimliksiz oge → dokunma

    /* Her gorev TEK bir yetkili hale sahiptir: (icerik, hangi liste).
     * Iki liste AYRI AYRI birlestirilirse, cope tasinan gorev aktif listenin
     * birlesiminde geri dirilir. Bu yuzden karar gorev basina, _ut damgasina
     * gore verilir; damga ayni zamanda gorevin HANGI LISTEDE oldugunu da tasir. */
    /* Esitlik durumunda hangi taraf kazanir?
     *  - Cihazda GONDERILMEMIS gorev yazmasi varsa yerel: kullanicinin henuz
     *    sunucuya ulasmamis niyeti ezilmemeli.
     *  - Yoksa sunucu: bu cihaz zaten uzlasmis demektir; aksi halde baska cihazda
     *    yapilan yeniden siralama (icerik degismedigi icin damga da ayni kalir)
     *    bu cihaza asla gecmez. */
    var localWinsTies = pendingTodoWrite();
    var win = {}, order = [];
    function consider(item, inTrash, isLocal) {
      var id = idOf(item);
      if (!id || gone[id]) return;
      var ts = Number(item._ut || 0);
      var cur = win[id];
      if (!cur) { win[id] = { item: item, trash: inTrash, ts: ts, local: isLocal }; order.push(id); return; }
      var wins = (ts > cur.ts) || (ts === cur.ts && (isLocal ? localWinsTies : !localWinsTies));
      if (wins) win[id] = { item: item, trash: inTrash, ts: ts, local: isLocal };
    }
    lTodos.forEach(function (x) { consider(x, false, true); });
    lTrash.forEach(function (x) { consider(x, true, true); });
    sTodos.forEach(function (x) { consider(x, false, false); });
    sTrash.forEach(function (x) { consider(x, true, false); });

    var outTodos = [], outTrash = [];
    order.forEach(function (id) { var w = win[id]; (w.trash ? outTrash : outTodos).push(w.item); });
    // Sira _so'dan gelir; esitlikte eklenme sirasi korunur (kararli siralama).
    function bySo(arr) {
      return arr.map(function (x, i) { return { x: x, i: i }; })
        .sort(function (a, b) { return (Number(a.x._so || 0) - Number(b.x._so || 0)) || (a.i - b.i); })
        .map(function (w) { return w.x; });
    }
    outTodos = bySo(outTodos); outTrash = bySo(outTrash);

    var changed = false;
    if (applyTodoValue('ho_todo', JSON.stringify(outTodos))) changed = true;
    if (applyTodoValue('ho_todo_trash', JSON.stringify(outTrash))) changed = true;
    if (changed && notifyTodos()) changed = false;   // T40: ekran yerinde tazelendi → sayfa yenilemesi gerekmez

    // Birlesim sunucudakinden farkliysa sunucu da uzlassin.
    if (JSON.stringify(outTodos) !== JSON.stringify(sTodos) ||
        JSON.stringify(outTrash) !== JSON.stringify(sTrash)) scheduleTodoPush();

    return changed;
  }

  function scheduleTodoPush() {
    if (todoPushPending) return;
    todoPushPending = true;
    setTimeout(function () { todoPushPending = false; pushTodos(); }, 1200);
  }

  /** T40: kopru gorev listesini degistirdi → uygulama ekrandaki listeyi depodan tazeler (sayfa yenilenmeden).
   *  Aksi halde ekran eski listeyi tutar ve sonraki yazma, baska yerde silinmis gorevi geri getirir. */
  function notifyTodos() {
    try { return typeof window.__HO_TODO_REFRESH === 'function' && window.__HO_TODO_REFRESH() === true; } catch (e) { return false; }
  }

  /** Gorev basina durum imzasi: hangi listede + icerik + damga (sira haric). */
  function todoSigs(todos, trash) {
    var m = {};
    function put(arr, inTrash) {
      arr.forEach(function (x) {
        var id = idOf(x); if (!id) return;
        var c = {}; Object.keys(x).forEach(function (kk) { if (kk !== '_so') c[kk] = x[kk]; });
        m[id] = (inTrash ? 'C' : 'A') + JSON.stringify(c);
      });
    }
    put(todos, false); put(trash, true);
    return m;
  }

  /**
   * T40 — KOK NEDEN: gonderim yaniti yerel listeyi OLDUGU GIBI eziyordu. Istek yoldayken silinen,
   * eklenen, duzenlenen ya da geri alinan gorev yanittaki eski hale donuyor ve "bekleyen yazma"
   * isareti de temizlendigi icin degisiklik sunucuya hic gitmiyordu.
   * Artik gonderildigi andan beri DEGISEN gorevlerde yerel hal korunur ve yeniden gonderilir;
   * degismeyenlerde eskisi gibi sunucu yaniti gecerlidir. Kalici silinenler (mezar tasi) geri gelmez.
   */
  function applyPushResult(res, sentTodos, sentTrash) {
    var srvTodos = Array.isArray(res.todos) ? res.todos : [], srvTrash = Array.isArray(res.trash) ? res.trash : [];
    var curTodos = parseArr(localStorage.getItem('ho_todo')) || [], curTrash = parseArr(localStorage.getItem('ho_todo_trash')) || [];
    var gone = parseObj(origGet(GONE_KEY)) || {};
    var was = todoSigs(sentTodos, sentTrash), now = todoSigs(curTodos, curTrash), touched = {}, n = 0;
    Object.keys(now).forEach(function (id) { if (now[id] !== was[id] && !gone[id]) { touched[id] = 1; n++; } });
    function fromServer(arr) { return arr.filter(function (x) { var id = idOf(x); return !id || (!touched[id] && !gone[id]); }); }
    function place(srv, cur) {
      if (!n) return srv;
      // Sira: yerelde duran her gorev yerel sirasinda; yalniz sunucuda olanlar kendi sirasinda.
      var pos = {}; cur.forEach(function (x, i) { var id = idOf(x); if (id) pos[id] = i; });
      return srv.concat(cur.filter(function (x) { return touched[idOf(x)]; }))
        .map(function (x, i) { var p = pos[idOf(x)]; return { x: x, s: p != null ? p : Number(x._so || 0), i: i }; })
        .sort(function (q, w) { return (q.s - w.s) || (q.i - w.i); })
        .map(function (w) { return w.x; });
    }
    var outTodos = place(fromServer(srvTodos), curTodos), outTrash = place(fromServer(srvTrash), curTrash);
    // Yanit eski: kalici silme istek yoldayken bildirildiyse sunucuda satir hala duruyordur.
    var goneOnSrv = srvTodos.concat(srvTrash).some(function (x) { return gone[idOf(x)]; });
    var ch = false;
    if (applyTodoValue('ho_todo', JSON.stringify(keepUnidentified('ho_todo', outTodos)))) ch = true;
    if (applyTodoValue('ho_todo_trash', JSON.stringify(keepUnidentified('ho_todo_trash', outTrash)))) ch = true;
    if (n) { var kt = loadKeyTs(), t = Date.now(); kt['ho_todo'] = t; kt['ho_todo_trash'] = t; writeJson(KEYTS_KEY, kt); }
    if (n || goneOnSrv) scheduleTodoPush();
    if (ch) notifyTodos();
    return ch;
  }

  /** Yerel gorevleri Sheet'e gonder; donen birlesmis kumeyi yerele uygula. */
  function pushTodos() {
    if (pushingTodos) { scheduleTodoPush(); return Promise.resolve(false); }
    var todos = parseArr(localStorage.getItem('ho_todo')) || [];
    var trash = parseArr(localStorage.getItem('ho_todo_trash')) || [];
    var gone = parseObj(origGet(GONE_KEY)) || {};
    pushingTodos = true;
    return gsCall('saveTodosUI', todos, trash, gone)
      .then(function (res) {
        pushingTodos = false;
        if (!res || res.ok === false) return false;
        // Sunucu kabul etti → bekleyen yazma damgalarini temizle (sonsuz gonderim olmasin).
        var kt0 = loadKeyTs(); kt0['ho_todo'] = 0; kt0['ho_todo_trash'] = 0; writeJson(KEYTS_KEY, kt0);
        return applyPushResult(res, todos, trash);
      })
      .catch(function (e) {
        pushingTodos = false;
        console.warn('[HO-SYNC] gorev gonderimi basarisiz, kuyrukta:', e && e.message);
        setTimeout(scheduleTodoPush, 8000);
        return false;
      });
  }

  /**
   * Sunucu kimliksiz ogeleri tutamaz (satir anahtari kimliktir). Yaniti uygularken
   * yereldeki kimliksiz ogeler yerinde korunur; aksi halde sessizce silinirlerdi.
   */
  function keepUnidentified(k, serverList) {
    var local = parseArr(localStorage.getItem(k)) || [];
    var orphans = local.filter(function (x) { return !idOf(x); });
    if (!orphans.length) return serverList;
    return orphans.concat(serverList);
  }

  /** Sheet'ten gorevleri cek. seed* yalnizca ilk cagrida AppState'ten gelir. */
  function pullTodos(seedTodo, seedTrash) {
    return gsCall('listTodosUI')
      .then(function (res) { return mergeTodos(res || { todos: [], trash: [] }, seedTodo, seedTrash); })
      .catch(function (e) {
        console.warn('[HO-SYNC] gorev cekilemedi:', e && e.message);
        return false;
      });
  }

  /* ---------------------------------------------------------------------------
   * TEK SEFERLIK MEZAR TASI TEMIZLIGI
   * -------------------------------------------------------------------------
   * Eski birlestirme hatasi, bos bir tarayici dolu olanin listesini silince
   * dusen gorevlerin TAMAMINI tek bir milisaniyede "kalici silinmis" damgaladi.
   * Bu damgalar Sheet'e gecince gorevler satir olarak da silinirdi.
   *
   * Bu temizlik her cihazda bir kez, senkrondan ONCE calisir ve mezar taslarini
   * bosaltir. Guvenlidir: mezar tasinin kaldirilmasi yalnizca HALA BIR CIHAZDA
   * DURAN gorevleri geri getirir. Kullanici gercekten kalici sildiyse gorev
   * hicbir cihazda durmuyordur ve hicbir sey geri gelmez.
   * ------------------------------------------------------------------------- */
  var GONE_RESET_TAG = 'hogas_gone_reset';
  var GONE_RESET_VER = '2026-12-03-gas5';   // gas5: cikarimla yazilmis hatali kayitlari temizler

  function resetBadTombstones() {
    try {
      if (origGet(GONE_RESET_TAG) === GONE_RESET_VER) return;
      var cur = parseObj(origGet(GONE_KEY));
      var n = cur ? Object.keys(cur).length : 0;
      origSet.call(localStorage, GONE_KEY, '{}');
      markKey(GONE_KEY, true);                   // sunucudaki kopya da mezar tasiyla dussun
      origSet.call(localStorage, GONE_RESET_TAG, GONE_RESET_VER);
      if (n) console.info('[HO-SYNC] eski hatali kalici-silme kaydi temizlendi: ' + n + ' adet');
    } catch (e) {}
  }
  resetBadTombstones();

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
   * KALICI SILME — YALNIZCA ACIK BILDIRIMLE
   * -------------------------------------------------------------------------
   * Kopru eskiden ho_todo listesinin KISALMASINDAN kalici silme cikariyordu.
   * Bu yanlisti: listeyi kisaltan tek sey silme degil. JSON yedegini geri
   * yuklemek listeyi bastan yazar; eski listede olup yenisinde olmayan her
   * gorev "kalici silindi" sanilip Sheet'teki satiri da siliniyordu. Ayni sey,
   * uygulama listeyi bir an kisa yazdiginda da oluyordu.
   *
   * Artik mezar tasini YALNIZCA uygulamanin kalici silme islevi yazdirir
   * (index.html > _purgeTodos > HO_SYNC.purge). Kopru hicbir seyi tahmin etmez.
   *
   * Bildirim ulasmazsa en kotusu silinen gorev baska bir cihazdan geri gelir;
   * veri kaybolmaz. Ters yon — duran gorevin sessizce silinmesi — kabul edilemez.
   */
  function markGone(ids) {
    if (!Array.isArray(ids) || !ids.length) return 0;
    var gone = parseObj(origGet(GONE_KEY)) || {}, now = Date.now(), n = 0;
    ids.forEach(function (x) {
      var id = (x && x.id != null) ? String(x.id) : String(x || '');
      if (!id || gone[id]) return;
      gone[id] = now; n++;
    });
    if (!n) return 0;
    origSet.call(localStorage, GONE_KEY, JSON.stringify(pruneGone(gone)));
    markKey(GONE_KEY, false);
    scheduleTodoPush();
    return n;
  }

  /**
   * Sunucu durumunu anahtar bazında yerele uygula.
   * Yalnızca sunucudaki anahtar YERELDEN DAHA YENİ ise üzerine yazılır; böylece
   * bu cihazın henüz gönderilmemiş yeni verisi silinmez.
   */
  function mergeServerState(serverState, serverKeyTs, serverTs) {
    var localKeyTs = loadKeyTs();
    var tombs = loadTombs();
    var changed = false, needPush = false, revChanged = false;

    // Mezar taşları iki taraftan birleşir; silinmiş kimlikler hiçbir listede dirilmez.
    // Temizlik mezar tasi hala gonderilmemisse sunucudaki ESKI kopyayi geri alma;
    // aksi halde az once temizlenen hatali kayitlar sunucudan tekrar inerdi.
    var goneTombPending = Number(tombs[GONE_KEY] || 0) > 0;
    var gone = mergeGone(parseObj(origGet(GONE_KEY)), goneTombPending ? null : parseObj(serverState[GONE_KEY]));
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
      if (TODO_KEYS[k]) return;             // GAS-4: Sheet ucu yonetir
      var sVal = Object.prototype.hasOwnProperty.call(serverState, k) ? serverState[k] : null;
      var lVal = localStorage.getItem(k);
      var sTs = Number(serverKeyTs[k] || serverTs || 0);
      var lTs = Number(localKeyTs[k] || 0);
      var tTs = Number(tombs[k] || 0);
      if (tTs >= sTs && tTs >= lTs) return;   // yerelde silinmiş, iki taraftan da yeni

      if (LIST_KEYS[k] || MAP_OF_LISTS[k]) {
        var merged = smartMerge(k, lVal, sVal, lTs >= sTs, gone);
        if (merged !== null) {
          if (merged !== lVal) { origSet.call(localStorage, k, merged); changed = true; if (k === 'ho_revisions') revChanged = true; }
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
    // T40: birlesen notlar ekrana da islenir. Ekran eski listeyi tutunca, ayni anda biten kayit esitlemesi
    // eski listeyi geri yaziyor ve baska cihazda eklenen gorev notu sunucudan da siliniyordu.
    if (revChanged) notifyTodos();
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
      if (TODO_KEYS[k]) { kt[k] = 0; continue; }                                              // GAS-4: Sheet ucu yonetir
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
    var go = function () { pendingReload = false; markSyncReload(); location.reload(); };
    chipEl.onclick = go;
    chipEl.onkeydown = function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go(); } };
    (document.body || document.documentElement).appendChild(chipEl);
  }
  function hideChip() { if (chipEl && chipEl.parentNode) chipEl.parentNode.removeChild(chipEl); chipEl = null; }

  /**
   * Bu yenilemeyi OTOMATIK SENKRON baslatti diye isaretler.
   * Uygulama acilista bir "hos geldin" zili calar; senkron sayfayi her
   * yeniledinde o zil yeniden caliyor ve dakikada bir zil sesi duyuluyordu.
   * Isaret uygulama tarafindan okunup silinir (sessionStorage: sekmeye ozel).
   */
  function markSyncReload() {
    try { sessionStorage.setItem('ho_sync_reload', '1'); } catch (e) {}
  }

  /** Bekleyen yenilemeyi güvenli ana kadar ertele. */
  function applyWhenSafe() {
    if (!pendingReload) return;
    if (userBusy()) { showChip(); setTimeout(applyWhenSafe, 8000); return; }
    pendingReload = false; hideChip(); markSyncReload(); location.reload();
  }

  /* -------------------------------------------------------------------------
   * KULLANICI AYARI
   * -----------------------------------------------------------------------
   * Otomatik senkron artik ayarlar ekranindan yonetilir (ho_settings):
   *   autoSyncEnabled — kapaliyken HIC zamanlayici kurulmaz, sunucuya hic
   *                     istek gitmez (acilistaki tek seferlik cekme haric).
   *   autoSyncMinutes — secilen aralik AYNEN uygulanir; eskisi gibi kullanici
   *                     bostayken aralik uzatilmaz, yoksa "secilen sure"
   *                     gercekte uygulanmamis olurdu.
   * Arka plandaki sekme yine atlanir: bu araligi degistirmez, yalnizca gorunur
   * olmayan sekmenin Apps Script gunluk kotasini yemesini onler.
   * ----------------------------------------------------------------------- */
  var SYNC_MIN_MINUTES = 1, SYNC_MAX_MINUTES = 240;

  function syncPrefs() {
    var def = { enabled: true, ms: AUTO_ACTIVE_MS };
    try {
      var raw = origGet('ho_settings');
      if (!raw) return def;
      var st = JSON.parse(raw);
      if (!st || typeof st !== 'object') return def;
      var on = (st.autoSyncEnabled === undefined) ? true : !!st.autoSyncEnabled;
      var m = Number(st.autoSyncMinutes);
      if (!isFinite(m) || m <= 0) m = AUTO_ACTIVE_MS / 60000;
      m = Math.min(SYNC_MAX_MINUTES, Math.max(SYNC_MIN_MINUTES, m));
      return { enabled: on, ms: Math.round(m * 60000) };
    } catch (e) { return def; }
  }

  function scheduleAuto() {
    if (autoTimer) { clearTimeout(autoTimer); autoTimer = null; }
    var pref = syncPrefs();
    if (!pref.enabled) return;                 // kapali: zamanlayici kurulmaz
    autoTimer = setTimeout(autoTick, pref.ms);
  }

  function autoTick() {
    if (!syncPrefs().enabled) { autoTimer = null; return; }   // bu arada kapatildiysa dur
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
      // GAS-4: gorevler ayri uctan gelir; AppState'te kalmis eski degerler tasima tohumu olur.
      return pullTodos(data.state['ho_todo'], data.state['ho_todo_trash']).then(function (todoChanged) {
        if (!changed && !todoChanged) return;
        if (auto) { pendingReload = true; applyWhenSafe(); return; }   // düzenli yenileme: güvenli ana ertele
        if (!sessionStorage.getItem(RELOAD_GUARD)) {                   // açılış çekmesi: hemen uygula
          sessionStorage.setItem(RELOAD_GUARD, '1');
          markSyncReload();
          location.reload();
        }
      });
    }).catch(function (e) {
      console.warn('[HO-SYNC] pull:', e && e.message);
      // Çekme başarısızsa damgaya DOKUNMA; bir sonraki denemede yine çekilsin.
      // T40: duzenli cekmenin tekrari "acilis cekmesi" sayiliyor, kullanici yazarken sayfayi ANINDA yeniliyordu.
      // Acilis cekmesi eskisi gibi basarana kadar denenir; duzenli cekme yalniz senkron aciksa ve guvenli anda uygulanir.
      setTimeout(function () { if (!auto) pullOnce(); else if (syncPrefs().enabled) pullOnce(true); }, 15000);
    });
  }

  /** Gorev anahtarlarindan biri yerelde damgalanmis mi (gonderilmeyi bekliyor)? */
  function pendingTodoWrite() {
    var kt = loadKeyTs();
    return Number(kt['ho_todo'] || 0) > 0 || Number(kt['ho_todo_trash'] || 0) > 0;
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
    // GAS-4: gorev listelerinde degisen/yeni ogelere guncelleme damgasi (_ut) basilir;
    // satir bazli birlestirme hangi tarafin daha yeni oldugunu buradan anlar.
    if (this === window.localStorage && TODO_KEYS[k] && !applyingTodos) {
      var stamped = stampTodos(prev, String(v));
      if (stamped !== null) { v = stamped; arguments[1] = stamped; }
    }
    origSet.apply(this, arguments);
    if (this === window.localStorage && isSynced(k)) {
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
    if (!syncPrefs().enabled) return;                                // T40: otomatik senkron kapalı → çekme ve yenileme YOK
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
  window.HO_SYNC = {
    push: function () { retryDelay = 0; flushPush(); },
    pull: pullOnce,
    auto: autoTick,
    // Ayar degistiginde uygulama bunu cagirir: yeni aralik SAYFA YENILENMEDEN
    // gecerli olur, kapatildiysa bekleyen zamanlayici hemen iptal edilir.
    reschedule: function () { scheduleAuto(); return syncPrefs(); },
    prefs: syncPrefs,
    // Uygulamanin kalici silme islevi cagirir; baska hicbir sey mezar tasi yazmaz.
    purge: markGone
  };

  /* ---- Uygulamanın kullandığı API (imzalar değişmedi) ---- */
  window.HO_GAS = {
    call: gsCall,
    aiGenerate: function (engine, prompt) { return gsCall('aiGenerate', engine, prompt); },
    generateFinalReport: function (engine, userName, userPrompt, format, catNames) { return gsCall('generateFinalReportUI', engine, userName, userPrompt || '', format || 'docx', catNames || null); },
    // GAS-T13: arka plan rapor işi (Vercel 300 sn sınırına takılmaz)
    startFinalReport: function (engine, userName, userPrompt, format, catNames) { return gsCall('startFinalReportUI', engine, userName, userPrompt || '', format || 'docx', catNames || null); },
    getReportJob: function (jobId) { return gsCall('getFinalReportJobUI', jobId); },
    // T18: görev revizyonları sunucu yedeği (GorevRevizyonlari sekmesi)
    syncTodoRevisions: function (list) { return gsCall('syncTodoRevisionsUI', list || []); },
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
    getAttachment: function (fileId) { return gsCall('getAttachmentUI', fileId); },
    deleteAttachment: function (fileId) { return gsCall('deleteAttachmentUI', fileId); }
  };
})();
