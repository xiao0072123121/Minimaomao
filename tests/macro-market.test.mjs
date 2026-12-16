import assert from 'node:assert/strict';
import worker, {isPublicDataPath} from '../src/worker.js';
import {dollarReference, treasuryReference} from '../src/macro-market.js';

const currencies = ['USD','JPY','GBP','CAD','SEK','CHF'];
const rows = currencies.map(currency=>`EXR.D.${currency}.EUR.SP00.A,D,${currency},EUR,SP00,A,2026-11-27,1,A`);
const csv = ['KEY,FREQ,CURRENCY,CURRENCY_DENOM,EXR_TYPE,EXR_SUFFIX,TIME_PERIOD,OBS_VALUE,OBS_STATUS', ...rows, 'x,D,USD,EUR,SP00,A,2026-11-30,1,A'].join('\n');
assert.deepEqual(dollarReference(csv),[{date:'2026-11-27',value:50.14348112}],'ignore incomplete currency baskets');
assert.deepEqual(treasuryReference('<m:properties><d:NEW_DATE>2026-11-27T00:00:00</d:NEW_DATE><d:BC_10YEAR m:type="Edm.Double">4.93</d:BC_10YEAR></m:properties><m:properties><d:NEW_DATE>2026-11-28T00:00:00</d:NEW_DATE><d:BC_10YEAR m:null="true" /></m:properties>'),[{date:'2026-11-27',value:4.93}]);
assert(isPublicDataPath('/api/macro/quote') && isPublicDataPath('/api/macro/history'));
assert(!isPublicDataPath('/api/sync'));
const invalid = await worker.fetch(new Request('https://test/api/macro/quote?symbol=UNKNOWN'),{},{});
assert.equal(invalid.status,400);
const rejected = await worker.fetch(new Request('https://test/api/macro/history?symbol=US10Y',{method:'POST'}),{},{});
assert.equal(rejected.status,405);
const originalFetch = globalThis.fetch;
const hosts = new Set();
try {
  globalThis.fetch = async url => {
    const requestUrl = new URL(url);
    hosts.add(requestUrl.hostname);
    if (requestUrl.hostname === 'quote.cnbc.com') {
      const symbol = requestUrl.searchParams.get('symbols');
      return Response.json({FormattedQuoteResult:{FormattedQuote:[{
        symbol, code:0, last:symbol === '.DXY' ? '100.1' : '4.23%', last_time:'2026-12-15T12:00:00Z'
      }]}});
    }
    if (requestUrl.hostname === 'data-api.ecb.europa.eu') return new Response(csv);
    return new Response('<m:properties><d:NEW_DATE>2026-12-15T00:00:00</d:NEW_DATE><d:BC_10YEAR>4.23</d:BC_10YEAR></m:properties>');
  };
  for (const symbol of ['DXY','US10Y']) {
    for (const kind of ['quote','history']) {
      const request = new Request(`https://test/api/macro/${kind}?symbol=${symbol}`);
      const response = await worker.fetch(request, {}, {});
      assert.equal(response.status, 200);
      const data = await response.json();
      assert.equal(data.symbol, symbol);
      if (kind === 'quote') assert.equal(data.value, symbol === 'DXY' ? 100.1 : 4.23);
      else assert.equal(data.points.length, 1);
    }
  }
  assert.deepEqual(hosts, new Set(['quote.cnbc.com','data-api.ecb.europa.eu','home.treasury.gov']));
} finally {
  globalThis.fetch = originalFetch;
}
console.log('Macro data: checked six-currency reference, percent units, missing values and read-only API');
