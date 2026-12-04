// Anonymous public lead records only. Incoming account credentials are never forwarded.
export const PORTFOLIO_ID = '5075281354358777856';
export const TRADERS = Object.freeze([
  {id:PORTFOLIO_ID,name:'熬鹰资本'},
  {id:'5271501457743196416',name:'发烧好了呢'},
  {id:'5126298543040831233',name:'Bran Brandon'},
  {id:'4751838302089254401',name:'Btc星辰'},
  {id:'4532994172262753536',name:'Sky株式会社'},
  {id:'5108371059752839168',name:'鎏渊'},
  {id:'5008273081378616064',name:'1000万u之路目前盈利十五万多u'},
  {id:'4788776444236355328',name:'星辰社区-意钦'},
  {id:'4708220152086930177',name:'风雪哥'},
  {id:'5170016259600335617',name:'爽翻天'},
  {id:'5152672783936404993',name:'Alpha猎手2026'},
]);
export const REFRESH_SECONDS = 120;
export const COPY_TRADES_PATH = '/api/copy-trading/trades';
const PREFIX = 'https://www.binance.com/bapi/futures/v1/friendly/future/copy-trade/lead-portfolio/';
const PUBLIC_POSITIONS_URL = new URL('../lead-data/positions', PREFIX).href;
const MAX_BYTES = 128 * 1024;
const MAX_POSITION_BYTES = 1024 * 1024;
const PAGE_SIZE = 20;
const HISTORY_PAGE_SIZE = 200;
const HISTORY_PAGE_LIMIT = 20;
const HISTORY_RETRY_MS = 8500;
const WEEK_MS = 7 * 86400000;
const entries = new Map();
const pending = new Map();
const beijing = new Intl.DateTimeFormat('sv-SE', {timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});

class SourceError extends Error {
  constructor(code,message,details = {}) { super(message); this.diagnostic = {code,...details}; }
}

function number(value) {
  if (value == null || typeof value === 'boolean' || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function timestamp(value) {
  const parsed = number(value);
  if (parsed == null || parsed <= 0 || parsed > 8640000000000000) return null;
  return beijing.format(new Date(parsed));
}

export function normalizeOrder(row) {
  const side = row.side, position = row.positionSide;
  const action = {'BUY:LONG':'开多/加多','SELL:LONG':'平多/减多','SELL:SHORT':'开空/加空','BUY:SHORT':'平空/减空'}[`${side}:${position}`]
    || ({BUY:'买入（开平待确认）',SELL:'卖出（开平待确认）'}[side]) || '方向待确认';
  return {symbol:String(row.symbol || '—'),side,position_side:position,action,
    time:timestamp(row.orderTime),time_ms:number(row.orderTime),updated_at:timestamp(row.orderUpdateTime),
    updated_ms:number(row.orderUpdateTime),
    price:number(row.avgPrice),quantity:number(row.executedQty),realized_pnl:number(row.totalPnl),
    base_asset:row.baseAsset,quote_asset:row.quoteAsset};
}

export function normalizePosition(row) {
  const closed = ['All Closed','Closed'].includes(row.status);
  const partial = row.status === 'Partially Closed' && row.closed == null;
  const state = closed ? 'closed' : partial ? 'open' : 'unknown';
  return {position_id:String(row.positionId || ''),symbol:String(row.symbol || '—'),
    direction:({Long:'多',Short:'空'})[row.side] || '待确认',
    status:({closed:'已平仓',open:'未平仓',unknown:'待确认'})[state],state,partial_closed:partial,source_status:row.status || null,
    opened_at:timestamp(row.opened),closed_at:timestamp(row.closed),closed_ms:number(row.closed),
    opened_ms:number(row.opened),updated_at:timestamp(row.updateTime),updated_ms:number(row.updateTime),
    entry_price:number(row.avgCost),close_price:number(row.avgClosePrice),closed_quantity:number(row.closedVolume)};
}

function normalizePublicPositions(data) {
  if (!Array.isArray(data)) throw new SourceError('INVALID_POSITIONS','币安公开持仓结构异常');
  const rows = [];
  for (const row of data) {
    const amount = number(row?.positionAmount);
    if (amount === 0) continue;
    const entry = number(row?.entryPrice);
    if (amount == null || !(entry > 0) || typeof row.symbol !== 'string' ||
        !/^[\p{L}\p{N}_-]{1,32}$/u.test(row.symbol) ||
        !['BOTH','LONG','SHORT'].includes(row.positionSide)) {
      throw new SourceError('INVALID_POSITIONS','币安公开持仓结构异常');
    }
    const short = row.positionSide === 'SHORT' || (row.positionSide === 'BOTH' && amount < 0);
    rows.push({symbol:row.symbol,direction:short ? '空' : '多',position_side:row.positionSide,entry_price:entry,
      remaining_quantity:Math.abs(amount),mark_price:number(row.markPrice),
      unrealized_pnl:number(row.unrealizedProfit),quote_asset:row.collateral});
  }
  return {rows};
}

export async function readBoundedJson(response, maxBytes = MAX_BYTES) {
  if (response.status !== 200 || !response.body) throw new SourceError('HTTP_ERROR',`数据源请求失败（HTTP ${response.status}）`,{http_status:response.status});
  const reader = response.body.getReader();
  const chunks = [];
  let length = 0;
  try {
    while (true) {
      const {done,value} = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maxBytes) throw new SourceError('RESPONSE_TOO_LARGE','币安响应超过读取上限');
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk,offset); offset += chunk.byteLength; }
  try { return JSON.parse(new TextDecoder().decode(bytes)); }
  catch (_) { throw new SourceError('INVALID_JSON','数据源返回了非 JSON 响应'); }
}

async function fetchSection(section,fetcher,portfolioId,prefix,page = 1,size = PAGE_SIZE) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(),5000);
  try {
    const current = section === 'current-positions';
    let url = current && prefix === PREFIX ? PUBLIC_POSITIONS_URL : prefix + section;
    const options = {headers:{'Content-Type':'application/json'},signal:controller.signal};
    if (section === 'detail' || current) url += '?portfolioId=' + portfolioId;
    else {
      options.method = 'POST';
      options.body = JSON.stringify({portfolioId,pageNumber:page,pageSize:size});
    }
    const response = await fetcher(url,options);
    const result = await readBoundedJson(response, current && prefix === PREFIX ? MAX_POSITION_BYTES : MAX_BYTES);
    if (result?.code !== '000000' || result.success !== true || !result.data || typeof result.data !== 'object') throw new SourceError('BINANCE_ERROR','币安接口返回错误',{binance_code:/^[A-Za-z0-9_-]{1,24}$/.test(result?.code) ? result.code : null});
    const data = result.data;
    let normalized;
    if (section === 'detail') {
      if (data.leadPortfolioId !== portfolioId) throw new SourceError('IDENTITY_MISMATCH','带单组合身份不匹配');
      normalized = {nickname:data.nickname,status:data.status,positionShow:data.positionShow,lastTradeTime:data.lastTradeTime};
    } else if (current) normalized = normalizePublicPositions(data);
    else {
      if (!Array.isArray(data.list) || data.list.length > size || data.list.some(row => !row || typeof row !== 'object' || Array.isArray(row))) throw new SourceError('INVALID_RECORDS','币安记录结构异常');
      normalized = {list:data.list,total:data.total};
    }
    const fetchedAt = response.headers.get('X-Source-Fetched-At');
    const stale = response.headers.get('X-Source-Stale') === '1';
    if (prefix !== PREFIX && (!fetchedAt || !Number.isFinite(Date.parse(fetchedAt)))) throw new SourceError('INVALID_SOURCE_TIME','采集服务缺少有效获取时间');
    return {data:normalized,fetched_at:fetchedAt,stale};
  } catch (error) {
    if (error instanceof SourceError) throw error;
    if (controller.signal.aborted) throw new SourceError('TIMEOUT','数据源请求超时（5秒）');
    throw new SourceError('NETWORK_ERROR','服务器无法连接数据源');
  } finally { clearTimeout(timeout); }
}

export function createReader({fetcher = fetch, prefix = PREFIX, cache = null, now = Date.now, wait = ms => new Promise(resolve => setTimeout(resolve,ms)), memory = entries, inflight = pending} = {}) {
  async function load(section,portfolioId,origin,context,historyPage) {
    const scope = historyPage ? `${section}/trades/${HISTORY_PAGE_SIZE}/${historyPage}` : section;
    const cacheId = `${prefix}:${portfolioId}:${scope}`;
    const key = new Request(`${origin}/__lead_records_v2/${encodeURIComponent(prefix)}/${portfolioId}/${scope}`);
    let previous = memory.get(cacheId);
    if (!previous && cache) {
      try {
        const response = await cache.match(key);
        if (response) {
          const saved = await readBoundedJson(response);
          if (Number.isFinite(saved.attempt) && (saved.data === null || (saved.data && typeof saved.data === 'object'))) previous = saved;
        }
      } catch (_) { /* A missing or unusable edge cache does not make up data. */ }
    }
    const ttl = historyPage && previous?.error ? HISTORY_RETRY_MS : REFRESH_SECONDS * 1000;
    if (previous && now() - previous.attempt < ttl) {
      memory.set(cacheId,previous);
      return previous;
    }
    if (inflight.has(cacheId)) return inflight.get(cacheId);
    const task = (async () => {
      let result;
      try {
        if (historyPage > 1) await wait(3000);
        const source = await fetchSection(section,fetcher,portfolioId,prefix,historyPage || 1,historyPage ? HISTORY_PAGE_SIZE : PAGE_SIZE);
        result = {data:source.data,fetched_at:source.fetched_at || new Date(now()).toISOString(),error:source.stale ? '采集暂时失败，保留上次成功记录' : null,diagnostic:source.stale ? {code:'SOURCE_STALE',upstream_host:new URL(prefix).hostname} : null};
      } catch (error) {
        result = {data:previous?.data ?? null,fetched_at:previous?.fetched_at ?? null,error:error.message,diagnostic:{...error.diagnostic,upstream_host:new URL(prefix).hostname}};
      }
      result.attempt = now();
      memory.set(cacheId,result);
      if (cache) {
        const write = cache.put(key,new Response(JSON.stringify(result),{headers:{'Content-Type':'application/json','Cache-Control':'public, max-age=86400'}})).catch(() => {});
        if (context?.waitUntil) context.waitUntil(write); else await write;
      }
      return result;
    })();
    inflight.set(cacheId,task);
    try { return await task; } finally { inflight.delete(cacheId); }
  }

  async function weeklyTrades(portfolioId, origin, context) {
    const checked = now();
    const cutoff = checked - WEEK_MS;
    const rows = [];
    const seen = new Set();
    let oldest = Infinity;
    let fetchedAt = null;
    let warning = null;
    let retryAfter = null;
    let complete = false;
    let descending = true;
    for (let page = 1; page <= HISTORY_PAGE_LIMIT; page++) {
      if (page > 1 && now() - checked >= 12500) {
        retryAfter = 0;
        break;
      }
      const saved = await load('order-history',portfolioId,origin,context,page);
      if (saved.error) warning = saved.error;
      if (!saved.data) {
        retryAfter = HISTORY_RETRY_MS;
        break;
      }
      if (!fetchedAt || Date.parse(saved.fetched_at) < Date.parse(fetchedAt)) fetchedAt = saved.fetched_at;
      const keys = [];
      for (const raw of saved.data.list) {
        const order = normalizeOrder(raw);
        const time = order.updated_ms || order.time_ms;
        if (!Number.isFinite(time) || time <= 0) continue;
        if (time > oldest) descending = false;
        oldest = Math.min(time, oldest);
        if (time < cutoff || time > checked || !(order.quantity > 0)) continue;
        const key = JSON.stringify([order.symbol,order.side,order.position_side,order.time_ms,order.updated_ms,order.price,order.quantity]);
        if (!seen.has(key)) rows.push(order);
        keys.push(key);
      }
      // A trade may move to the following page if newer orders arrive mid-read.
      keys.forEach(key => seen.add(key));
      if ((descending && oldest < cutoff) || saved.data.list.length < HISTORY_PAGE_SIZE ||
          (Number.isSafeInteger(saved.data.total) && page * HISTORY_PAGE_SIZE >= saved.data.total)) {
        complete = true;
        break;
      }
    }
    rows.sort((a,b) => (b.updated_ms || b.time_ms) - (a.updated_ms || a.time_ms));
    return {portfolio_id:portfolioId, status:complete ? warning ? 'stale' : 'ok' : fetchedAt ? 'partial' : 'unavailable',
      fetched_at:fetchedAt, rows, window_start:cutoff, checked_at:checked,
      error:warning || (complete ? null : '暂未读完近 7 天的记录'), retry_after_ms:retryAfter};
  }

  return async function snapshot(request,context) {
    const url = new URL(request.url);
    if (request.method !== 'GET') return {error:'仅支持GET请求',http_status:405};
    const portfolioId = url.searchParams.get('portfolio_id') || PORTFOLIO_ID;
    if ([...url.searchParams.keys()].some(key => key !== 'portfolio_id') || url.searchParams.getAll('portfolio_id').length > 1 || !TRADERS.some(trader => trader.id === portfolioId)) return {error:'尚未配置这个带单组合',http_status:400};
    if (url.pathname === COPY_TRADES_PATH) return weeklyTrades(portfolioId,url.origin,context);
    const result = {portfolio_id:portfolioId,traders:TRADERS,source:'Binance 公开带单记录',source_url:`https://www.binance.bh/zh-CN/copy-trading/lead-details/${portfolioId}`,timezone:'Asia/Shanghai',refresh_seconds:REFRESH_SECONDS,checked_at:new Date(now()).toISOString()};
    let first = true;
    for (const [name,section,normalize] of [['orders','order-history',normalizeOrder],['positions','position-history',normalizePosition],['profile','detail',null]]) {
      // Space reads on a cold request; cached sections do not create upstream traffic.
      if (!first && !memory.has(`${prefix}:${portfolioId}:${section}`)) await wait(1200);
      first = false;
      const saved = await load(section,portfolioId,url.origin,context);
      const view = {status:saved.data == null ? 'unavailable' : saved.error ? 'stale' : 'ok',fetched_at:saved.fetched_at,error:saved.error,diagnostic:saved.diagnostic || null};
      if (normalize) {
        const key = name === 'orders' ? 'time_ms' : 'closed_ms';
        view.rows = (saved.data?.list || []).map(normalize).sort((a,b) => (b[key] || 0) - (a[key] || 0));
        view.total = saved.data?.total ?? null;
      } else view.data = saved.data;
      result[name] = view;
    }
    const profile = result.profile;
    const visibility = profile.status === 'ok' ? profile.data?.positionShow : null;
    if (visibility === true) {
      const saved = await load('current-positions',portfolioId,url.origin,context);
      const available = saved.data != null && !saved.error;
      result.current_positions = {status:available ? 'ok' : 'unavailable',
        rows:available ? saved.data.rows : [],fetched_at:available ? saved.fetched_at : null,
        error:available ? null : '币安公开持仓暂不可用',diagnostic:saved.diagnostic};
    } else {
      result.current_positions = {status:visibility === false ? 'hidden' : 'unavailable',rows:[],
        fetched_at:visibility === false ? profile.fetched_at : null,
        error:visibility === false ? null : '当前持仓公开状态待核验'};
    }
    return result;
  };
}

const defaultReader = createReader();
export async function copyTradingSnapshot(request,context,relayPrefix = null) {
  const edgeCache = typeof caches !== 'undefined' ? caches.default : null;
  if (!edgeCache && !relayPrefix) return defaultReader(request,context);
  return createReader({cache:edgeCache,prefix:relayPrefix || PREFIX})(request,context);
}
