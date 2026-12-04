import {readBoundedJson} from './copy-trading.js';

export const MARK_PRICES_PATH = '/api/copy-trading/marks';
const MARK_SOURCE = 'https://fapi.binance.com/fapi/v1/premiumIndex';
const MAX_SYMBOLS = 40;
const CACHE_MS = 15000;
const MAX_AGE_MS = 45000;
const symbolPattern = /^[\p{L}\p{N}_-]{1,32}$/u;

export function createMarkReader({fetcher = fetch, now = Date.now} = {}) {
  let marks = new Map();
  let lastAttempt = -Infinity;
  let pending = null;

  async function exchangeMarks() {
    if (pending) return pending;
    if (now() - lastAttempt < CACHE_MS) return marks;
    lastAttempt = now();
    pending = (async () => {
      try {
        const response = await fetcher(MARK_SOURCE, {signal:AbortSignal.timeout(5000), redirect:'error'});
        const rows = await readBoundedJson(response, 512 * 1024);
        if (!Array.isArray(rows)) return marks;
        const current = new Map();
        for (const row of rows) {
          if (typeof row?.symbol !== 'string' || !symbolPattern.test(row.symbol)) continue;
          const price = Number(row.markPrice);
          if (Number.isFinite(price) && price > 0 && Number.isSafeInteger(row.time)) {
            current.set(row.symbol, {symbol:row.symbol, price, time:row.time});
          }
        }
        if (current.size) marks = current;
      } catch (_) {
        // Keep only price records whose exchange timestamps are still fresh.
      }
      return marks;
    })();
    try { return await pending; } finally { pending = null; }
  }

  return async function markSnapshot(request, relayOrigin) {
    if (request.method !== 'GET') return {http_status:405, error:'仅支持 GET 请求'};
    const query = new URL(request.url).searchParams;
    const symbols = (query.get('symbols') || '').split(',');
    if (query.size !== 1 || query.getAll('symbols').length !== 1 || symbols.length > MAX_SYMBOLS ||
        symbols.some(symbol => !symbolPattern.test(symbol))) return {http_status:400, error:'标记价格品种参数无效'};
    const requested = new Set(symbols);
    let rows;
    if (relayOrigin) {
      const relay = new URL('/minimaomao' + MARK_PRICES_PATH, relayOrigin);
      relay.searchParams.set('symbols', [...requested].join(','));
      try {
        const response = await fetcher(relay.href, {signal:AbortSignal.timeout(7000), redirect:'manual'});
        if (!response.ok) return {http_status:503, error:'标记价格暂不可用', diagnostic:{upstream_status:response.status}};
        rows = (await readBoundedJson(response, 16 * 1024)).marks;
      } catch (error) {
        return {http_status:503, error:'标记价格暂不可用', diagnostic:{code:error.diagnostic?.code || 'RELAY_UNAVAILABLE'}};
      }
    } else {
      const snapshot = await exchangeMarks();
      rows = [...requested].map(symbol => snapshot.get(symbol)).filter(Boolean);
    }
    const checked = now();
    if (!Array.isArray(rows)) return {http_status:503, error:'标记价格暂不可用'};
    const fresh = rows.filter(row => row && requested.has(row.symbol) && Number.isFinite(row.price) && row.price > 0 &&
      Number.isSafeInteger(row.time) && row.time >= checked - MAX_AGE_MS && row.time <= checked + 5000);
    return {marks:fresh};
  };
}

export const markPriceSnapshot = createMarkReader();
