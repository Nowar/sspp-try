// 即時報價代理（Cloudflare Worker）
// 用法：https://<你的 worker 網址>/?s=VT,0050.TW,TWD=X
// 回傳：{ at: 伺服器時間(毫秒), q: [{ s, price, prev, time, cur, tz } 或 { s, error }] }
//   price = 最新成交價、prev = 前一交易日收盤、time = 報價時間（秒）、cur = 幣別、tz = 交易所時區
//   rs/re = 正規交易時段起訖（秒），用來判斷現在是否盤中
//   ext = 美股盤前／盤後／夜盤最新成交 { price, time, session: 'pre'|'post'|'night' }，正規時段內或沒有成交時不回傳
// 除錯：?s=SPY&debug=1 會多回傳 Yahoo quote 端點裡所有跟盤前／盤後／夜盤有關的原始欄位

// 只允許你的網站從瀏覽器呼叫；網址不同請改這裡
const ALLOW = ['https://nowar.github.io'];
const OK = /^[A-Z0-9.=^-]{1,15}$/;   // 只接受正常的代號格式
const MAX = 20;                       // 一次最多幾檔
const UA = 'Mozilla/5.0';
const isUS = s => !/\.TWO?$|=X$|^\^/.test(s);   // .TW 上市、.TWO 上櫃（如 00865B.TWO）都不是美股

// 美股盤前盤後：另外抓一次含延長時段的分鐘線，取最後一筆成交；台股、匯率、指數沒有延長時段
// 注意：Yahoo 的分鐘線只到美東 20:00，夜盤（20:00–04:00）不在裡面，夜盤另外用 quote 端點取（見下）
async function extHours(s) {
  if (!isUS(s)) return null;
  try {
    const r = await fetch(
      `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(s)}?interval=1m&range=1d&includePrePost=true`,
      { headers: { 'User-Agent': UA }, cf: { cacheTtl: 15 } },
    );
    if (!r.ok) return null;
    const res = (await r.json()).chart.result[0];
    const ts = res.timestamp || [], cl = (res.indicators.quote[0] || {}).close || [];
    const tp = res.meta.currentTradingPeriod || {}, R = tp.regular || {}, P = tp.pre || {};
    for (let i = ts.length - 1; i >= 0; i--) {
      if (cl[i] == null) continue;
      const t = ts[i];
      if (t >= R.start && t < R.end) return null;                 // 最後一筆在正規時段內：不需要延長時段價格
      const session = t >= R.end ? 'post' : (P.start && t >= P.start ? 'pre' : 'post');
      return { price: cl[i], time: t, session };
    }
  } catch (e) { /* 抓不到就不回傳 */ }
  return null;
}

// ---------- 夜盤：Yahoo quote 端點需要 cookie + crumb ----------
let CK = null;   // { crumb, cookie, t }，Worker 實例存活期間重複使用
async function getCrumb(force) {
  if (!force && CK && Date.now() - CK.t < 6 * 3600e3) return CK;
  const r1 = await fetch('https://fc.yahoo.com', { headers: { 'User-Agent': UA }, redirect: 'manual' });
  const sc = r1.headers.getSetCookie ? r1.headers.getSetCookie() : [r1.headers.get('set-cookie') || ''];
  const cookie = sc.map(c => c.split(';')[0]).filter(Boolean).join('; ');
  const r2 = await fetch('https://query1.finance.yahoo.com/v1/test/getcrumb', { headers: { 'User-Agent': UA, Cookie: cookie } });
  if (!r2.ok) throw new Error('crumb ' + r2.status);
  CK = { crumb: await r2.text(), cookie, t: Date.now() };
  return CK;
}
// Yahoo 新欄位預設不一定會回，明確指定要的欄位
const QF = 'symbol,marketState,regularMarketPrice,regularMarketTime,postMarketPrice,postMarketTime,preMarketPrice,preMarketTime,overnightMarketPrice,overnightMarketTime,overnightMarketChange,overnightMarketChangePercent';
// 除錯用：把 Yahoo 另外兩個端點裡跟夜盤有關的欄位也列出來，找出夜盤價到底在哪
async function probe(s) {
  const c = await getCrumb(false), H = { 'User-Agent': UA, Cookie: c.cookie }, out = {};
  const pick = o => Object.fromEntries(Object.entries(o || {}).filter(([k]) => /overnight|marketstate/i.test(k)));
  try {
    const r = await fetch(`https://query1.finance.yahoo.com/v10/finance/quoteSummary/${encodeURIComponent(s)}?modules=price&crumb=${encodeURIComponent(c.crumb)}`, { headers: H });
    out.quoteSummary = r.ok ? pick((await r.json()).quoteSummary.result[0].price) : 'HTTP ' + r.status;
  } catch (e) { out.quoteSummary = String(e); }
  try {
    const r = await fetch(`https://query1.finance.yahoo.com/v7/finance/quote?symbols=${encodeURIComponent(s)}&crumb=${encodeURIComponent(c.crumb)}`, { headers: H });
    out.quoteNoFields = r.ok ? pick((await r.json()).quoteResponse.result[0]) : 'HTTP ' + r.status;
  } catch (e) { out.quoteNoFields = String(e); }
  try {
    const r = await fetch(`https://query2.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(s)}?interval=1m&range=1d&includePrePost=true`, { headers: { 'User-Agent': UA } });
    const m = (await r.json()).chart.result[0].meta;
    out.chartMeta = Object.keys(m).filter(k => /overnight|state|prepost/i.test(k));
    out.chartPeriods = Object.keys(m.currentTradingPeriod || {});
  } catch (e) { out.chart = String(e); }
  return out;
}
// 回傳 { 代號: quote 物件 }；失敗回 {}（夜盤只是加分資訊，不能拖垮主要報價）
async function quoteMap(syms) {
  if (!syms.length) return {};
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const c = await getCrumb(attempt > 0);
      const r = await fetch(
        `https://query1.finance.yahoo.com/v7/finance/quote?symbols=${encodeURIComponent(syms.join(','))}&fields=${QF}&crumb=${encodeURIComponent(c.crumb)}`,
        { headers: { 'User-Agent': UA, Cookie: c.cookie }, cf: { cacheTtl: 15 } },
      );
      if (r.status === 401 || r.status === 403) { CK = null; continue; }   // crumb 過期，換一組重試
      if (!r.ok) return {};
      const out = {};
      for (const o of (await r.json()).quoteResponse.result || []) out[o.symbol] = o;
      return out;
    }
  } catch (e) { /* 抓不到就沒有夜盤價 */ }
  return {};
}
// 從 quote 物件取夜盤價；欄位名稱用 overnightMarketPrice / overnightMarketTime（秒）
function overnight(o) {
  if (!o) return null;
  const price = o.overnightMarketPrice, time = o.overnightMarketTime;
  return price != null && time ? { price, time, session: 'night' } : null;
}

export default {
  async fetch(req) {
    const origin = req.headers.get('Origin') || '';
    const cors = {
      'Access-Control-Allow-Origin': ALLOW.includes(origin) ? origin : ALLOW[0],
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Vary': 'Origin',
    };
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors });

    const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
      status,
      headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'max-age=15' },
    });

    const url = new URL(req.url);
    const syms = (url.searchParams.get('s') || '')
      .split(',').map(s => s.trim().toUpperCase()).filter(s => OK.test(s)).slice(0, MAX);
    if (!syms.length) return json({ error: '用法：?s=VT,0050.TW,TWD=X' }, 400);

    const QM = await quoteMap(syms.filter(isUS));

    if (url.searchParams.get('debug')) {
      // 只列出跟延長時段有關的欄位，確認 Yahoo 現在實際用什麼名字
      const pick = o => Object.fromEntries(Object.entries(o || {}).filter(([k]) => /market(state|price|time|change)|overnight|pre|post/i.test(k)));
      const us = syms.filter(isUS);
      return json({ at: Date.now(), crumbOK: !!CK, quote: Object.fromEntries(us.map(s => [s, pick(QM[s])])), probe: us[0] ? await probe(us[0]) : null });
    }

    const q = await Promise.all(syms.map(async s => {
      try {
        const r = await fetch(
          `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(s)}?interval=1m&range=1d`,
          { headers: { 'User-Agent': UA }, cf: { cacheTtl: 15 } },
        );
        if (!r.ok) return { s, error: 'Yahoo 回應 ' + r.status };
        const m = (await r.json()).chart.result[0].meta;
        let ext = await extHours(s);
        // 夜盤成交比盤前／盤後／正規時段的最後一筆都新，才採用
        const on = overnight(QM[s]);
        if (on && on.time > Math.max(ext ? ext.time : 0, m.regularMarketTime || 0)) ext = on;
        return {
          s,
          ext,
          price: m.regularMarketPrice,
          prev: m.chartPreviousClose ?? m.previousClose,
          time: m.regularMarketTime,
          cur: m.currency,
          tz: m.exchangeTimezoneName,
          rs: m.currentTradingPeriod?.regular?.start,   // 本次（或最近一次）正規交易時段開始（秒）
          re: m.currentTradingPeriod?.regular?.end,     // 結束（秒）
        };
      } catch (e) {
        return { s, error: String(e) };
      }
    }));
    return json({ at: Date.now(), q });
  },
};
