/* =============================================================================
 * THE HANDOVER — Vercel sunucu-taraflı GAS vekili (API proxy)
 * =============================================================================
 * Arayüzden gelen /api/gas isteklerini Google Apps Script Web App'ine iletir.
 * API anahtarı Vercel ortam değişkeninde (API_KEY) tutulur; tarayıcıya hiçbir
 * zaman gönderilmez. Böylece son kullanıcı cihazlarında kurulum gerekmez.
 *
 * Gerekli Vercel Environment Variables (Dashboard › Settings › Environment Variables):
 *   GAS_URL  = https://script.google.com/macros/s/.../exec
 *   API_KEY  = Script Properties'teki API_KEY değeri
 *
 * Node.js runtime, sunucu zaman aşımı 60 sn (GAS'ın kendi tavanı 6 dk; uzun
 * işlemler için Vercel Pro/Fluid gerekir — mevcut raporlama uçları şimdilik
 * standart Hobby planıyla uyumlu).
 * ============================================================================= */
module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    res.status(405).json({ status: 'error', message: 'method_not_allowed' });
    return;
  }
  const url = process.env.GAS_URL;
  const key = process.env.API_KEY;
  if (!url || !key) {
    res.status(500).json({ status: 'error', message: 'not_configured: GAS_URL veya API_KEY tanımlı değil (Vercel Environment Variables)' });
    return;
  }

  // Gövde ya nesne olarak gelir (JSON body-parser) ya da string olarak (text/plain).
  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch (e) { body = null; }
  }
  if (!body || typeof body !== 'object' || !body.fn) {
    res.status(400).json({ status: 'error', message: 'bad_request: fn eksik' });
    return;
  }

  const payload = { key: key, fn: String(body.fn), args: Array.isArray(body.args) ? body.args : [] };

  try {
    const upstream = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(payload),
      redirect: 'follow'
    });
    const text = await upstream.text();
    // GAS yanıtı JSON olarak doğrudan geçiririz; başarısızsa olduğu gibi aktarırız.
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.status(upstream.ok ? 200 : upstream.status).send(text);
  } catch (e) {
    res.status(502).json({ status: 'error', message: 'upstream_error: ' + (e && e.message || String(e)) });
  }
};
