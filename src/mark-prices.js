import {readBoundedJson} from './copy-trading.js';

export const MARK_PRICES_PATH = '/api/copy-trading/marks';
export const LAST_PRICES_PATH = '/api/copy-trading/prices';
const BINANCE_API = 'https://fapi.binance.com';
const MAX_SYMBOLS = 40;
const CACHE_MS = 15000;
const MAX_AGE_MS = 45000;
const symbolPattern = /^[\p{L}\p{N}_-]{1,32}$/u;

export function createPriceReader({fetcher = fetch, now = Date.now, latest = false} = {}) {
  const path = latest ? LAST_PRICES_PATH : MARK_PRICES_PATH;
  const source = BINANCE_API + (latest ? '/fapi/v2/ticker/price' : '/fapi/v1/premiumIndex');
  const field = latest ? 'prices' : 'marks';
  const label = latest ? '当前价格' : '标记价格';
  let snapshot = {quotes:new Map(), snapshot_time:null};
  let lastAttempt = -Infinity;
  let pending = null;

  async function exchangePrices() {
    if (pending) return pending;
    if (now() - lastAttempt < CACHE_MS) return snapshot;
    lastAttempt = now();
    pending = (async () => {
      try {
        const response = await fetcher(source, {signal:AbortSignal.timeout(5000), redirect:'error'});
        const rows = await readBoundedJson(response, 512 * 1024);
        if (!Array.isArray(rows)) return snapshot;
        const current = new Map();
        for (const row of rows) {
          if (typeof row?.symbol !== 'string' || !symbolPattern.test(row.symbol)) continue;
          const price = Number(latest ? row.price : row.markPrice);
          if (Number.isFinite(price) && price > 0 && Number.isSafeInteger(row.time) && row.time > 0) {
            current.set(row.symbol, {symbol:row.symbol, price, time:row.time});
          }
        }
        if (current.size) snapshot = {quotes:current, snapshot_time:now()};
      } catch (_) {
        // Keep the last successful snapshot until its freshness window expires.
      }
      return snapshot;
    })();
    try { return await pending; } finally { pending = null; }
  }

  return async function priceSnapshot(request, relayOrigin) {
    if (request.method !== 'GET') return {http_status:405, error:'仅支持 GET 请求'};
    const query = new URL(request.url).searchParams;
    const symbols = (query.get('symbols') || '').split(',');
    if (query.size !== 1 || query.getAll('symbols').length !== 1 || symbols.length > MAX_SYMBOLS ||
        symbols.some(symbol => !symbolPattern.test(symbol))) return {http_status:400, error:label + '品种参数无效'};
    const requested = new Set(symbols);
    let rows;
    let snapshotTime;
    if (relayOrigin) {
      const relay = new URL('/minimaomao' + path, relayOrigin);
      relay.searchParams.set('symbols', [...requested].join(','));
      try {
        const response = await fetcher(relay.href, {signal:AbortSignal.timeout(7000), redirect:'manual'});
        if (!response.ok) return {http_status:503, error:label + '暂不可用', diagnostic:{upstream_status:response.status}};
        const payload = await readBoundedJson(response, 16 * 1024);
        rows = payload[field];
        snapshotTime = payload.snapshot_time;
      } catch (error) {
        return {http_status:503, error:label + '暂不可用', diagnostic:{code:error.diagnostic?.code || 'RELAY_UNAVAILABLE'}};
      }
    } else {
      const saved = await exchangePrices();
      rows = [...requested].map(symbol => saved.quotes.get(symbol)).filter(Boolean);
      snapshotTime = saved.snapshot_time;
    }
    const checked = now();
    if (!Array.isArray(rows)) return {http_status:503, error:label + '暂不可用'};
    // A current ticker response can legitimately contain an older last trade.
    if (latest && (!Number.isSafeInteger(snapshotTime) || snapshotTime < checked - MAX_AGE_MS || snapshotTime > checked + 5000)) {
      return {prices:[], snapshot_time:null};
    }
    const fresh = rows.filter(row => row && requested.has(row.symbol) && Number.isFinite(row.price) && row.price > 0 &&
      Number.isSafeInteger(row.time) && row.time > 0 && row.time <= checked + 5000 && (latest || row.time >= checked - MAX_AGE_MS));
    return latest ? {prices:fresh, snapshot_time:snapshotTime} : {marks:fresh};
  };
}

export const markPriceSnapshot = createPriceReader();
export const lastPriceSnapshot = createPriceReader({latest:true});
