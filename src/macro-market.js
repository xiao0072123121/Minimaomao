const SYMBOLS = new Map([['DXY', '.DXY'], ['US10Y', 'US10Y']]);
const QUOTE_URL = 'https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol';
const ECB_URL = 'https://data-api.ecb.europa.eu/service/data/EXR/D.USD+JPY+GBP+CAD+SEK+CHF.EUR.SP00.A';
const TREASURY_URL = 'https://home.treasury.gov/resource-center/data-chart-center/interest-rates/pages/xml';
const RELAY_URL = 'https://43-128-79-156.sslip.io/minimaomao/api/macro/';
const MAX_SOURCE_BYTES = 128 * 1024;
const MAX_POINTS = 30;
const cache = new Map();
const pending = new Map();

function numeric(value) {
  const text = String(value ?? '').trim();
  return /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)%?$/.test(text) ? Number.parseFloat(text) : null;
}

async function readText(url) {
  const response = await fetch(url, {signal:AbortSignal.timeout(7000),headers:{Accept:'*/*','User-Agent':'Minimaomao Market Monitor/1.0'}});
  if (!response.ok || !response.body) throw new Error('macro source unavailable');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let data = '', bytes = 0;
  try {
    for (;;) {
      const {value, done} = await reader.read();
      if (done) return data + decoder.decode();
      bytes += value.byteLength;
      if (bytes > MAX_SOURCE_BYTES) { await reader.cancel(); throw new Error('macro response too large'); }
      data += decoder.decode(value,{stream:true});
    }
  } finally { reader.releaseLock(); }
}

async function readQuote(symbol) {
  const upstream = SYMBOLS.get(symbol);
  const url = new URL(QUOTE_URL);
  url.search = new URLSearchParams({symbols:upstream, requestMethod:'quick',noform:'1',partnerId:'2',fund:'1',exthrs:'1',output:'json'});
  const payload = JSON.parse(await readText(url));
  const quote = payload?.FormattedQuoteResult?.FormattedQuote?.find(row => row.symbol === upstream && row.code === 0);
  const value = numeric(quote?.last);
  const timestamp = Date.parse(quote?.last_time);
  if (value == null || !Number.isFinite(timestamp) || (symbol === 'DXY' && value <= 0)) throw new Error('invalid quote');
  const previous = numeric(quote.previous_day_closing);
  return {symbol, value, timestamp, previous, high:numeric(quote.high), low:numeric(quote.low),
    source:symbol === 'DXY' ? 'CNBC / ICE' : 'CNBC / Tradeweb', sourceUrl:`https://www.cnbc.com/quotes/${upstream}`};
}

function sortPoints(points) {
  return [...points].sort(([a],[b])=>a.localeCompare(b)).slice(-MAX_POINTS).map(([date,value])=>({date,value}));
}

export function dollarReference(csv) {
  const groups = new Map();
  for (const line of csv.split(/\r?\n/).slice(1)) {
    const [,,currency,,,,date,raw] = line.split(',', 8);
    const rate = numeric(raw);
    if (!['USD','JPY','GBP','CAD','SEK','CHF'].includes(currency) || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !(rate>0)) continue;
    if (!groups.has(date)) groups.set(date,{});
    groups.get(date)[currency] = rate;
  }
  const values = new Map();
  for (const [date, {USD,JPY,GBP,CAD,SEK,CHF}] of groups) {
    if (![USD,JPY,GBP,CAD,SEK,CHF].every(rate=>rate>0)) continue;
    // ICE's six-currency formula, using ECB EUR reference rates to derive the crosses.
    const value = 50.14348112 * USD**(-0.576) * (JPY/USD)**0.136 * (USD/GBP)**(-0.119)
      * (CAD/USD)**0.091 * (SEK/USD)**0.042 * (CHF/USD)**0.036;
    values.set(date,value);
  }
  return sortPoints(values);
}

export function treasuryReference(xml) {
  const values = new Map();
  for (const row of xml.matchAll(/<m:properties>([\s\S]*?)<\/m:properties>/g)) {
    const date = /<d:NEW_DATE(?:\s[^>]*)?>(\d{4}-\d{2}-\d{2})T/.exec(row[1])?.[1];
    const value = numeric(/<d:BC_10YEAR(?:\s[^>]*)?>([^<]+)<\/d:BC_10YEAR>/.exec(row[1])?.[1]);
    if (date && value != null) values.set(date,value);
  }
  return sortPoints(values);
}

async function readHistory(symbol) {
  const now = new Date();
  if (symbol === 'DXY') {
    const url = new URL(ECB_URL);
    const start = new Date(now.getTime()-50*86400000).toISOString().slice(0,10);
    url.search = new URLSearchParams({startPeriod:start,endPeriod:now.toISOString().slice(0,10),format:'csvdata',detail:'dataonly'});
    return {symbol,points:dollarReference(await readText(url)),source:'欧洲央行参考汇率，按 ICE 权重估算',sourceUrl:'https://data.ecb.europa.eu/data/datasets/EXR'};
  }
  const months = [0,1].map(offset=>new Date(Date.UTC(now.getUTCFullYear(),now.getUTCMonth()-offset,1)).toISOString().slice(0,7).replace('-',''));
  const feeds = await Promise.all(months.map(month=>readText(`${TREASURY_URL}?data=daily_treasury_yield_curve&field_tdr_date_value_month=${month}`)));
  const points = sortPoints(new Map(feeds.flatMap(treasuryReference).map(({date,value})=>[date,value])));
  return {symbol,points,source:'美国财政部 10 年期恒定期限收益率',sourceUrl:'https://home.treasury.gov/resource-center/data-chart-center/interest-rates'};
}

export async function macroSnapshot(request, direct) {
  const url = new URL(request.url);
  const kind = url.pathname.split('/').at(-1);
  const symbol = url.searchParams.get('symbol');
  if (request.method !== 'GET') return {http_status:405,error:'仅支持公开行情查询'};
  if (!SYMBOLS.has(symbol) || [...url.searchParams.keys()].join() !== 'symbol' || !['quote','history'].includes(kind)) return {http_status:400,error:'标的或查询参数无效'};
  const key = `${direct ? 'direct' : 'relay'}:${kind}:${symbol}`;
  const current = cache.get(key);
  if (current?.expires > Date.now()) return current.data;
  if (pending.has(key)) return pending.get(key);
  const read = async () => {
    try {
      const data = direct ? await (kind === 'quote' ? readQuote(symbol) : readHistory(symbol))
        : JSON.parse(await readText(`${RELAY_URL}${kind}?symbol=${symbol}`));
      if (data?.symbol !== symbol || (kind === 'history' && !data?.points?.length) || (kind === 'quote' && !Number.isFinite(data?.value))) throw new Error('macro response invalid');
      cache.set(key,{data,expires:Date.now()+(data.stale ? 30000 : kind==='quote' ? 60000 : 1800000)});
      return data;
    } catch (_) {
      const data = current?.data?.symbol === symbol ? {...current.data, stale:true} : {http_status:503,error:'暂时无法读取公开行情'};
      cache.set(key,{data,expires:Date.now()+30000});
      return data;
    } finally { pending.delete(key); }
  };
  const task = read();
  pending.set(key,task);
  return task;
}
