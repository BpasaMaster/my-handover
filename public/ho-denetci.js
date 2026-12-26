/* =============================================================================
 * MyHandover — MÜKERRER VE YAKIN KAYIT DENETÇİSİ (T45)
 * -----------------------------------------------------------------------------
 * YALNIZ HESAP YAPAR: kayıtlara, depoya, sunucuya ve uygulama durumuna YAZMAZ;
 * hiçbir metni cihaz dışına göndermez. Dosya yüklenemezse uygulama eskisi gibi çalışır.
 *
 *   HO_DENETCI.tara(ogeler, secenek)            → Promise<{n, ms, ciftler, fazla}>
 *   HO_DENETCI.eslestir(satirlar, ogeler, sec.) → Promise<{satirId: {puan, oge, neden}}>
 *   HO_DENETCI.ayniMetin(metin, ogeler, kat)    → temiz metni aynı olan öğeler
 *   HO_DENETCI.fark(a, b)                       → {a:[{t, f}], b:[{t, f}]}  (f = karşıda yok)
 *   HO_DENETCI.ozet(metin)                      → kısa özet kodu (metin saklanmasın diye)
 *
 * öğe: { id, hamId, tur, metin, kat, son, kisi, durum, koken?, kaynak? }
 *   koken  = kaydın istemci kimliği ('todo-<görev kimliği>')
 *   kaynak = görevin geldiği kaydın kimliği (fromEntry)
 * ============================================================================= */
(function (g) {
  'use strict';
  var ESIK = 0.80, BUTCE = 8, EN_COK = 300;
  var KATLA = { 'ç': 'c', 'ğ': 'g', 'ı': 'i', 'ö': 'o', 'ş': 's', 'ü': 'u', 'â': 'a', 'î': 'i', 'û': 'u' };
  // Uygulamanın kendi yazdığı ekler: devir eki, durum, son tarih, arşiv, atanan, Ekler ve Rev satırları
  var EKLER = [
    /\s*(?:—|-)\s*\[\d{4}[.\-]\d{2}[.\-]\d{2}\]\s*\[[^\]]+\]\s*Döneminden Aktarılan/gi,
    /\s*\[(?:Devam|Beklemede|Tamamlandı|KRİTİK)[^\[\]]*(?:\[KRİTİK\][^\[\]]*)?\]/g,
    /\s*\[Son tarih:[^\]]*\]/gi, /\s*\(arşiv\)/gi,
    /\s*—\s*Atanan:[^\n\[]*$/gim, /^\s*Ekler:.*$/gim, /^\s*Rev\s+\d+\S*(?:\s+\S+)?\s*\([^)]*\)[^\n]*$/gim
  ];
  var ATLA = {}; 've ile icin bu bir da de olarak olan the of to and'.split(' ').forEach(function (w) { ATLA[w] = 1; });

  function temiz(t) {
    var s = String(t == null ? '' : t).normalize('NFKC').replace(/[\u200b-\u200d\ufeff]/g, '');
    EKLER.forEach(function (r) { s = s.replace(r, ' '); });
    return s.replace(/^[\s▢□☐•○●▪➢✓-]+/gm, '').replace(/^\d{1,2}[.)]\s+/gm, ''); // satır başı işaret ve sıra numarası
  }
  function sadelestir(s) {
    return s.toLocaleLowerCase('tr-TR').replace(/[çğıöşüâîû]/g, function (c) { return KATLA[c]; })
      .replace(/(\d)[.\/-](?=\d)/g, '$1').replace(/[^a-z0-9]+/g, ' ').trim();
  }
  // Referans kodu: ANTBBHP202600001, SRV-00-001, DS-000 …
  function kodlar(s) {
    var o = {}, n = 0;
    (s.toUpperCase().match(/(?:^|[^A-Z0-9ÇĞİÖŞÜ])[A-ZÇĞİÖŞÜ]{2,}(?:\d{3,}|[-_\/]\d{2,}(?:[-_\/]\d{2,})+|[-_\/]\d{3,})(?![A-Z0-9])/g) || [])
      .forEach(function (x) { var k = x.replace(/[^A-Z0-9ÇĞİÖŞÜ]/g, ''); if (!o[k]) { o[k] = 1; n++; } });
    return { k: o, n: n };
  }
  function kok(w) { return /^[a-z]{7,}$/.test(w) ? w.slice(0, 6) : w; }
  function kume(n) {
    var s = new Set(); if (!n) return s;
    // tek haneli rakam da ayırt eder (3 numaralı ≠ 4 numaralı)
    n.split(' ').forEach(function (w) { if ((w.length > 1 || /\d/.test(w)) && !ATLA[w]) s.add(kok(w)); });
    return s;
  }
  function katHazirla(kat) {
    var a = [];
    Object.keys(kat || {}).forEach(function (id) {
      var k = sadelestir(String(kat[id] || '')).replace(/^\d+ /, '');
      if (k.length >= 5) a.push(new RegExp('^(?:\\d{1,2} )?' + k + '(?: hakkinda| hk)? (?=\\S)'));
    });
    return a;
  }
  function onekSil(n, desenler) {
    for (var i = 0; i < desenler.length; i++) { var m = n.replace(desenler[i], ''); if (m !== n && m.length >= 12) return m; }
    return n;
  }
  // Aynı metin yeniden çözümlenmesin (yalnız bellekte; sayfa kapanınca silinir)
  var bellek = new Map(), bellekKat = '';
  function coz(metin, desenler, katIz) {
    if (katIz !== bellekKat || bellek.size > 8000) { bellek.clear(); bellekKat = katIz; }
    var v = bellek.get(metin); if (v) return v;
    var t = temiz(metin), n = onekSil(sadelestir(t), desenler);
    v = { n: n, t: kume(n), r: kodlar(t), l: t.split(/\n+/).map(function (x) { return kume(sadelestir(x)); }).filter(function (x) { return x.size >= 6; }) };
    bellek.set(metin, v); return v;
  }
  function ozet(metin) { // cyrb53
    var s = String(metin), a = 0xdeadbeef, b = 0x41c6ce57;
    for (var i = 0, c; i < s.length; i++) { c = s.charCodeAt(i); a = Math.imul(a ^ c, 2654435761); b = Math.imul(b ^ c, 1597334677); }
    a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
    b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
    return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36);
  }
  function gun(v) { return String(v || '').replace(/[^0-9]/g, '').slice(0, 8); }

  function Agirlik(df, N) { return function (w) { return Math.log(1 + N / (df.get(w) || 1)); }; }
  function ortak(a, b, w) { var o = 0, k = a, u = b; if (a.size > b.size) { k = b; u = a; } k.forEach(function (x) { if (u.has(x)) o += w(x); }); return o; }
  function topla(s, w) { var o = 0; s.forEach(function (x) { o += w(x); }); return o; }
  function puanla(a, b, w) { // a, b: {c: çözüm, w: ağırlık, lw: [satır ağırlığı]}
    var o = ortak(a.c.t, b.c.t, w), butun = 2 * o / ((a.w + b.w) || 1);
    var icinde = Math.min(a.c.t.size, b.c.t.size) >= 6 ? o / (Math.min(a.w, b.w) || 1) : 0, satir = 0;
    if (Math.min(a.c.t.size, b.c.t.size) < 6) return { butun: 0, icinde: 0, satir: 0, m: 0 }; // kısa metin yalnız kesin eşleşmede
    a.c.l.forEach(function (x, i) { b.c.l.forEach(function (y, j) { var d = 2 * ortak(x, y, w) / ((a.lw[i] + b.lw[j]) || 1); if (d > satir) satir = d; }); });
    return { butun: butun, icinde: icinde, satir: satir, m: Math.max(butun, icinde, satir) };
  }
  function kodDurumu(a, b) { var ort = 0; Object.keys(a.r.k).forEach(function (x) { if (b.r.k[x]) ort++; }); return { ortak: ort, zit: !!(a.r.n && b.r.n && !ort) }; }
  function rakamFarki(a, b) { // kısa olanda bulunup ötekinde olmayan rakamlı kelime; boyları yakınsa iki yön
    var f = function (x, y) { var v = false; x.t.forEach(function (w) { if (/\d/.test(w) && !y.t.has(w)) v = true; }); return v; };
    var yakin = Math.min(a.t.size, b.t.size) / (Math.max(a.t.size, b.t.size) || 1) > 0.7;
    return yakin ? (f(a, b) || f(b, a)) : (a.t.size < b.t.size ? f(a, b) : f(b, a));
  }

  // Ana iş parçacığını bloklamadan ilerler: her ~8 ms'de bir tarayıcıya sıra verir
  function Nefes(butce) {
    var kanal = typeof MessageChannel === 'function' ? new MessageChannel() : null, bas = Date.now(), saat = (g.performance && g.performance.now) ? function () { return g.performance.now(); } : Date.now;
    bas = saat();
    var ara = function () { return new Promise(function (r) { if (kanal) { kanal.port1.onmessage = function () { r(); }; kanal.port2.postMessage(0); } else setTimeout(r, 0); }); };
    return { gerek: function () { return saat() - bas >= butce; }, ver: function () { return ara().then(function () { bas = saat(); }); }, bitir: function () { if (kanal) { kanal.port1.close(); kanal.port2.close(); } }, saat: saat };
  }
  function hazirla(ogeler, sec, nefes) {
    var desen = katHazirla(sec.kat), iz = ozet(JSON.stringify(sec.kat || {})), L = [], df = new Map(), i = 0;
    var adim = function () {
      for (; i < ogeler.length; i++) {
        var o = ogeler[i], c = coz(String(o.metin == null ? '' : o.metin), desen, iz);
        if (c.n) { L.push({ o: o, c: c }); c.t.forEach(function (w) { df.set(w, (df.get(w) || 0) + 1); }); }
        if (nefes.gerek()) { i++; return nefes.ver().then(adim); }
      }
      return Promise.resolve();
    };
    return adim().then(function () {
      var w = Agirlik(df, L.length), k = 0;
      var tart = function () {
        for (; k < L.length; k++) { var x = L[k]; x.w = topla(x.c.t, w); x.lw = x.c.l.map(function (l) { return topla(l, w); }); if (nefes.gerek()) { k++; return nefes.ver().then(tart); } }
        return Promise.resolve();
      };
      return tart().then(function () { return { L: L, df: df, w: w, desen: desen, iz: iz }; });
    });
  }

  function tara(ogeler, secenek) {
    var sec = secenek || {}, nefes = Nefes(sec.butce || BUTCE), t0 = nefes.saat(), esik = sec.esik || ESIK, iptal = sec.iptal || function () { return false; };
    return hazirla(ogeler || [], sec, nefes).then(function (H) {
      var L = H.L, N = L.length, w = H.w, dizin = new Map(), ayni = new Map(), ham = new Map(), koken = new Map(), kaynak = new Map(), out = [], fazla = 0, sik = Math.max(30, N * 0.15), i = 0;
      L.forEach(function (x, k) { ham.set(x.o.tur.indexOf('gorev') === 0 ? 'g:' + x.o.hamId : 'k:' + x.o.hamId, k); if (x.o.koken) koken.set(x.o.koken, k); if (x.o.kaynak) kaynak.set(String(x.o.kaynak), k); });
      var ekle = function (a, b, neden, p) {
        if (out.length >= EN_COK) { fazla++; return; }
        var kd = kodDurumu(L[a].c, L[b].c), x = L[a].o, y = L[b].o, ayniMetin = L[a].c.n === L[b].c.n, katF = String(x.kat || '') !== String(y.kat || ''), sonF = gun(x.son) !== gun(y.son);
        var puan = neden === 'koken' ? 100 : (ayniMetin ? (katF || sonF ? 99 : 100) : Math.min(99, Math.floor(p.m * 100 + 1e-6)));
        out.push({ a: x, b: y, puan: puan, grup: puan === 100 ? 'kesin' : (puan >= 85 ? 'yuksek' : 'olasi'), neden: neden || (ayniMetin ? 'metin' : 'yakin'), ayniMetin: ayniMetin, icinde: !ayniMetin && !!p && p.icinde >= 0.98 && p.butun < 0.9,
          katFarkli: katF, sonFarkli: sonF, rakamFarkli: !ayniMetin && rakamFarki(L[a].c, L[b].c), ortakKod: kd.ortak, iz: [ozet(L[a].c.n), ozet(L[b].c.n)] });
      };
      var bakildi = function (a, b) { var A = L[a].o, B = L[b].o; // köken bağı: kayıt bu görevden, ya da görev bu kayıttan
        var kg = A.tur.indexOf('gorev') === 0 ? [B, A] : [A, B]; if (kg[0].tur.indexOf('gorev') === 0 || kg[1].tur.indexOf('gorev') !== 0) return false;
        return (kg[0].koken && kg[0].koken === 'todo-' + kg[1].hamId) || (kg[1].kaynak && kg[1].kaynak === kg[0].hamId); };
      var adim = function () {
        for (; i < N; i++) {
          if (iptal()) return Promise.resolve(null);
          var a = L[i], ov = new Map(), gorulen = {};
          (ayni.get(a.c.n) || []).forEach(function (j) { gorulen[j] = 1; ekle(j, i, bakildi(j, i) ? 'koken' : '', null); });
          // köken bağı: metinler hiç benzemese de (kelime dizininde buluşmasalar da) bulunur
          (a.o.tur.indexOf('gorev') === 0 ? [koken.get('todo-' + a.o.hamId), a.o.kaynak ? ham.get('k:' + a.o.kaynak) : null] : [a.o.koken ? ham.get('g:' + a.o.koken.replace(/^todo-/, '')) : null, kaynak.get(String(a.o.hamId))])
            .forEach(function (k) { if (k != null && k < i && !gorulen[k] && bakildi(k, i)) { gorulen[k] = 1; ekle(k, i, 'koken', null); } });
          a.c.t.forEach(function (x) { var p = dizin.get(x); if (p && H.df.get(x) <= sik) for (var q = 0; q < p.length; q++) ov.set(p[q], (ov.get(p[q]) || 0) + w(x)); });
          ov.forEach(function (o, j) {
            if (gorulen[j]) return; var b = L[j]; if (o / (Math.min(a.w, b.w) || 1) < 0.30) return;
            if (kodDurumu(b.c, a.c).zit) return; // farklı referans kodu → aday değil
            var p = puanla(b, a, w); if (p.m >= esik) ekle(j, i, bakildi(j, i) ? 'koken' : '', p);
          });
          a.c.t.forEach(function (x) { var p = dizin.get(x); if (!p) dizin.set(x, p = []); p.push(i); });
          if (!ayni.has(a.c.n)) ayni.set(a.c.n, []); ayni.get(a.c.n).push(i);
          if (nefes.gerek()) { i++; return nefes.ver().then(adim); }
        }
        return Promise.resolve(true);
      };
      return adim().then(function (tamam) {
        nefes.bitir(); if (!tamam) return null;
        out.sort(function (x, y) { return y.puan - x.puan; });
        return { n: (ogeler || []).length, ms: Math.round(nefes.saat() - t0), ciftler: out, fazla: fazla };
      });
    });
  }

  // İçe aktarılan her satır için en benzer mevcut öğe. satir: {id, dosyaId, metin, kat}
  function eslestir(satirlar, ogeler, secenek) {
    var sec = secenek || {}, nefes = Nefes(sec.butce || BUTCE), esik = sec.esik || ESIK, out = {}, S = satirlar || [];
    return hazirla((ogeler || []).concat(S.map(function (x) { return { metin: x.metin, satir: x, tur: 'satir' }; })), sec, nefes).then(function (H) {
      var M = H.L.filter(function (x) { return !x.o.satir; }), R = H.L.filter(function (x) { return x.o.satir; }), kimlik = {}, i = 0;
      (ogeler || []).forEach(function (o) { kimlik[String(o.hamId)] = o; });
      S.forEach(function (x) { if (x.dosyaId && kimlik[x.dosyaId]) out[x.id] = { puan: 100, oge: kimlik[x.dosyaId], neden: 'kimlik' }; });
      var adim = function () {
        for (; i < R.length; i++) {
          var r = R[i], id = r.o.satir.id;
          if (!out[id]) M.forEach(function (m) {
            var p = 0; if (m.c.n === r.c.n) p = 100; else if (!kodDurumu(m.c, r.c).zit) { var q = puanla(m, r, H.w); if (q.m >= esik) p = Math.min(99, Math.floor(q.m * 100 + 1e-6)); }
            if (p && (!out[id] || p > out[id].puan)) out[id] = { puan: p, oge: m.o, neden: p === 100 ? 'metin' : 'yakin' };
          });
          if (nefes.gerek()) { i++; return nefes.ver().then(adim); }
        }
        return Promise.resolve();
      };
      return adim().then(function () { nefes.bitir(); return out; });
    });
  }
  function ayniMetin(metin, ogeler, kat) {
    var d = katHazirla(kat), iz = ozet(JSON.stringify(kat || {})), n = coz(String(metin || ''), d, iz).n; if (!n) return [];
    return (ogeler || []).filter(function (o) { return coz(String(o.metin || ''), d, iz).n === n; });
  }
  // Yan yana görünüm: kelimeler bozulmadan bölünür; karşı metinde kökü bulunmayan parça işaretlenir
  function fark(a, b) {
    var kl = function (t) { var s = new Set(); sadelestir(String(t || '')).split(' ').forEach(function (w) { s.add(w); }); return s; }, A = kl(a), B = kl(b);
    var bol = function (t, K) { var o = []; (String(t || '').match(/\S+[^\S\n]*|\s+/g) || []).forEach(function (p) { // satır sonu ayrı parça: vurgu alt satıra taşmaz
      var f = sadelestir(p).split(' ').some(function (w) { return w && !K.has(w); }), s = o[o.length - 1]; if (s && s.f === f) s.t += p; else o.push({ t: p, f: f }); }); return o; };
    return { a: bol(a, B), b: bol(b, A) };
  }
  g.HO_DENETCI = { surum: 'T45', tara: tara, eslestir: eslestir, ayniMetin: ayniMetin, fark: fark, ozet: ozet, _normal: function (t, kat) { return onekSil(sadelestir(temiz(t)), katHazirla(kat)); } };
})(typeof window !== 'undefined' ? window : globalThis);
