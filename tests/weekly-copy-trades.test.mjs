import assert from 'node:assert/strict';
import {COPY_TRADES_PATH, PORTFOLIO_ID, createReader} from '../src/copy-trading.js';
import worker, {isPublicDataPath} from '../src/worker.js';

const now = Date.parse('2026-12-04T13:30:00+08:00');
const cutoff = now - 7 * 86400000;
const order = (updated, created = updated - 1000) => ({
  symbol:'ANTUSDT', side:'BUY', positionSide:'LONG', orderUpdateTime:updated,
  orderTime:created, avgPrice:'100', executedQty:'1', baseAsset:'ANT', quoteAsset:'USDT',
});
const first = Array.from({length:50},(_, i) => order(now - (i + 1) * 60000));
const second = [first.at(-1), order(cutoff, cutoff - 172800000), ...Array.from({length:48},(_, i) => order(cutoff - i - 1))];
const calls = [];
function request(id = PORTFOLIO_ID) {
  return new Request('https://test' + COPY_TRADES_PATH + '?portfolio_id=' + id);
}
function reader(blockSecondPage = false) {
  return createReader({now:() => now, wait:async () => {}, memory:new Map(), inflight:new Map(), fetcher:async (url, options) => {
    const body = JSON.parse(options.body);
    assert.equal(body.portfolioId,PORTFOLIO_ID);
    assert.equal(options.headers.Authorization,undefined);
    assert.match(url,/order-history$/);
    calls.push([body.pageNumber,body.pageSize]);
    if (blockSecondPage && body.pageNumber === 2) return new Response('blocked',{status:503});
    return Response.json({code:'000000',success:true,data:{list:body.pageNumber === 1 ? first : second,total:364}});
  }});
}

assert.equal(isPublicDataPath(COPY_TRADES_PATH),true);
assert.equal((await worker.fetch(request('unknown'),{},{})).status,400);
const read = reader();
const result = await read(request());
assert.equal(result.status,'ok');
assert.equal(result.window_start,cutoff);
assert.equal(result.rows.length,51,'include the boundary, remove the overlap, and omit older fills');
assert.equal(result.rows.at(-1).updated_ms,cutoff,'use the displayed fill update time for the window');
assert.deepEqual(calls,[[1,50],[2,50]],'stop after reaching the cutoff and avoid fetching older pages');
assert.deepEqual((await read(request())).rows,result.rows);
assert.equal(calls.length,2,'reuse fresh pages');

const gap = await reader(true)(request());
assert.equal(gap.status,'partial');
assert.equal(gap.rows.length,50);
assert.match(gap.error,/503/);
