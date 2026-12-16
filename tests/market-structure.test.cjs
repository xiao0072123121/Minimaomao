const test = require("node:test");
const assert = require("node:assert/strict");
const { analyze } = require("../public/market-structure.js");

const bar = c => ({ o: c, c, h: c + .25, l: c - .25 });
const bars = (...prices) => Array(14).fill(103).concat(prices).map(bar);
const setup = bars(102, 100, 102, 106, 110, 108, 106, 105, 106, 109);

test("pivot requires two later closed bars and stores both indices", () => {
  const partial = setup.slice(0, -1);
  assert.equal(analyze(partial).external.swings.at(-1).index, 18);
  const point = analyze(setup).external.swings.at(-1);
  assert.deepEqual([point.index, point.confirmed, point.label], [21, 23, "HL"]);
});

test("wicks and closes inside the ATR buffer do not break structure", () => {
  const wick = { ...bar(110.26), h: 114 };
  assert.equal(analyze([...setup, wick]).external.events.length, 0);
  const result = analyze([...setup, wick, bar(112), bar(114)]);
  assert.equal(result.status, "多头趋势");
  assert.deepEqual(result.external.events.map(e => [e.type, e.index]), [["BOS", 25]]);
  assert.equal(result.external.protection.price, 104.75);
});

test("new HL is protected only after a continuation break; CHoCH precedes reversal", () => {
  const rise = [...setup, ...[113, 117, 120, 118, 116, 114, 116, 119].map(bar)];
  assert.equal(analyze(rise).external.protection.price, 104.75);
  rise.push(...[121, 123, 120, 116].map(bar));
  assert.equal(analyze(rise).external.protection.price, 113.75);
  const turn = [...rise, ...[112, 108, 110, 111, 114, 112, 110].map(bar)];
  assert.equal(analyze(turn).status, "趋势过渡");
  const result = analyze([...turn, bar(106)]);
  assert.equal(result.status, "空头趋势");
  assert.deepEqual(result.external.events.map(e => e.type), ["BOS", "BOS", "CHoCH", "BOS"]);
  assert.equal(result.external.protection.price, 114.25);
  const mirror = analyze([...turn, bar(106)].map(b => bar(220 - b.c)));
  assert.equal(mirror.status, "多头趋势");
  assert.equal(mirror.external.protection.price, 105.75);
});

test("small swings separate the two layers", () => {
  const input = bars(102.9, 102.8, 102.9, 103, 103.1, 103, 102.95);
  const { external, internal } = analyze(input.map(b => ({ ...b, h: b.c + .85, l: b.c - .05 })));
  assert.equal(external.swings.length, 1);
  assert.equal(internal.swings.length, 2);
});

test("three compact alternating highs and lows identify a range", () => {
  assert.equal(analyze(bars(...Array(4).fill([101, 99, 101, 104, 106, 104]).flat())).status, "区间震荡");
  assert.equal(analyze([]).status, "等待结构确认");
});

test("only the five chart intervals pass the Worker proxy and the module is public", async t => {
  const { default: worker } = await import("../src/worker.js");
  t.mock.method(globalThis, "fetch", async url => Response.json({ interval: url.searchParams.get("interval") }));
  for (const interval of ["1d", "4h", "1h", "15m", "5m", "1m"]) {
    const url = "https://test/api/binance/fapi/v1/klines?symbol=BTCUSDT&endTime=1796363200000&interval=" + interval;
    const response = await worker.fetch(new Request(url), {}, {});
    assert.equal(response.status, interval === "1m" ? 400 : 200);
    if (response.ok) assert.equal((await response.json()).interval, interval);
  }
  const response = await worker.fetch(new Request("https://test/market-structure.js"), {
    ASSETS: { fetch: () => new Response("asset") }
  }, {});
  assert.equal(await response.text(), "asset");
});
