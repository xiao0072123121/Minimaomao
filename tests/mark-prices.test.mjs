import assert from 'node:assert/strict';
import {createPriceReader, LAST_PRICES_PATH, MARK_PRICES_PATH} from '../src/mark-prices.js';
import {estimateUnrealized} from '../public/copy-trading-records.js';
import worker, {isPublicDataPath} from '../src/worker.js';

const request = (symbols, options) => new Request('https://test' + MARK_PRICES_PATH + '?' +
  new URLSearchParams({symbols}), options);
let now = 1796363200000;
let error = false;
const calls = [];
const reader = createPriceReader({now:() => now, fetcher:async (url, options) => {
  calls.push({url:String(url),options});
  if (error) throw new Error('source down');
  return Response.json([
    {symbol:'ANTUSDT', markPrice:'116.10000', time:now},
    {symbol:'牛来USDT', markPrice:'0.031', time:now},
    {symbol:'BTCUSDT', markPrice:'50000', time:now},
    {symbol:'STALEUSDT', markPrice:'10', time:now - 46000},
    {symbol:'BADUSDT', markPrice:'0', time:now},
    {symbol:'FUTUREUSDT', markPrice:'20', time:now + 10000},
  ]);
}});
assert.equal(isPublicDataPath(MARK_PRICES_PATH),true);
const bad = await worker.fetch(request('https://bad'),{},{});
assert.equal(bad.status,400);
assert.equal((await reader(request('',{method:'POST'}))).http_status,405);
assert.equal((await reader(request(Array(41).fill('ETHUSDT').join(',')))).http_status,400);
assert.equal(calls.length,0);

const [first, second] = await Promise.all([
  reader(request('ANTUSDT,ANTUSDT,牛来USDT,STALEUSDT,BADUSDT,FUTUREUSDT')),
  reader(request('BTCUSDT')),
]);
assert.deepEqual(first.marks.map(row => [row.symbol,row.price]),[['ANTUSDT',116.1],['牛来USDT',0.031]]);
assert.deepEqual(second.marks.map(row => row.symbol),['BTCUSDT']);
assert.equal(calls.length,1,'coalesce concurrent requests for different symbol sets');
assert.equal(calls[0].url,'https://fapi.binance.com/fapi/v1/premiumIndex');
assert.deepEqual(await reader(request('ANTUSDT')), {marks:[first.marks[0]]});
assert.equal(calls.length,1,'reuse the market snapshot during the refresh interval');
error = true;
now += 16000;
assert.deepEqual(await reader(request('ANTUSDT')), {marks:[first.marks[0]]}, 'a transient outage preserves a still-fresh exchange quote');
now += 30000;
assert.deepEqual(await reader(request('ANTUSDT')), {marks:[]}, 'never report expired prices as current');

const relay = createPriceReader({now:() => now, fetcher:async (url, options) => {
  assert.equal(String(url),'https://relay.test/minimaomao/api/copy-trading/marks?symbols=ANTUSDT');
  assert.equal(options.headers,undefined,'public requests must not forward caller credentials');
  return Response.json({marks:[{symbol:'ANTUSDT', price:110,time:now}, {symbol:'BTCUSDT',price:55,time:now}]});
}});
assert.deepEqual((await relay(request('ANTUSDT',{headers:{Authorization:'test-only'}}),'https://relay.test/minimaomao-data/')).marks,
  [{symbol:'ANTUSDT',price:110,time:now}]);

const lastPriceRequest = new Request('https://test' + LAST_PRICES_PATH + '?symbols=ANTUSDT');
assert.equal(isPublicDataPath(LAST_PRICES_PATH),true);
const tradeTime = now - 300000;
error = false;
const lastPrices = createPriceReader({latest:true, now:() => now, fetcher:async url => {
  assert.equal(url,'https://fapi.binance.com/fapi/v2/ticker/price');
  if (error) throw new Error('source down');
  return Response.json([{symbol:'ANTUSDT',price:'114.88',markPrice:'115.49',time:tradeTime}]);
}});
const last = {prices:[{symbol:'ANTUSDT',price:114.88,time:tradeTime}],snapshot_time:now};
assert.deepEqual(await lastPrices(lastPriceRequest),last,'use the latest trade from a fresh quote snapshot');
error = true;
now += 16000;
assert.deepEqual(await lastPrices(lastPriceRequest),last,'keep the prior snapshot timestamp during outages');
now += 30000;
assert.deepEqual(await lastPrices(lastPriceRequest),{prices:[],snapshot_time:null},'a failed quote feed must not make cached prices look current');
const lastRelay = createPriceReader({latest:true, now:() => now, fetcher:async url => {
  assert.equal(url,'https://relay.test/minimaomao/api/copy-trading/prices?symbols=ANTUSDT');
  return Response.json({...last, snapshot_time:now});
}});
assert.deepEqual(await lastRelay(lastPriceRequest,'https://relay.test'),{...last,snapshot_time:now});

const holding = {symbol:'ANTUSDT',direction:'空',entry_price:110,remaining_quantity:20};
assert.deepEqual(estimateUnrealized(holding,115),{value:-100,quote:'USDT'});
assert.deepEqual(estimateUnrealized(holding,105),{value:100,quote:'USDT'});
assert.deepEqual(estimateUnrealized({...holding, direction:'多', symbol:'BTCUSDC'},115),{value:100,quote:'USDC'});
assert.equal(estimateUnrealized({...holding, remaining_quantity:null},115),null);
assert.equal(estimateUnrealized({...holding, symbol:'BTCUSD_PERP'},115),null);
assert.equal(estimateUnrealized(holding,null),null);
