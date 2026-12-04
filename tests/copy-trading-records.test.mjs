import assert from 'node:assert/strict';
import {mergeRecords,reconstructHoldings,recordColumns,tradeActivity} from '../public/copy-trading-records.js';
import {normalizeOrder,normalizePosition} from '../src/copy-trading.js';

const start = Date.parse('2026-11-26T01:00:00Z');
const position = (id,side,status,opened,closed,updated) => normalizePosition({positionId:id,symbol:'BTCUSDT',side,status,opened,closed,updateTime:updated,avgCost:100,avgClosePrice:110,closedVolume:2});
const order = (side,positionSide,time,price=105,quantity=1) => normalizeOrder({symbol:'BTCUSDT',side,positionSide,orderTime:time,avgPrice:price,executedQty:quantity});
const snapshot = (positions,orders) => ({positions:{rows:positions},orders:{rows:orders}});

const open = position('partial','Long','Partially Closed',start,null,start+5000);
const closed = position('closed','Long','All Closed',start+10000,start+20000,start+20000);
assert.equal(open.status,'未平仓');
assert.equal(open.state,'open');
assert.equal(open.partial_closed,true);
assert.equal(closed.state,'closed');
assert.equal(normalizePosition({status:'unexpected',closed:null}).state,'unknown','missing a close is not proof of an open position');
assert.equal(normalizePosition({status:'Partially Closed',closed:start}).state,'unknown','contradictory status stays unconfirmed');

const rows = mergeRecords(snapshot([closed,open],[
  order('SELL','LONG',start+18000,111),order('BUY','LONG',start+10000,101),
  order('BUY','LONG',start+1000,102),order('BUY','LONG',start+30000,120),
]));
assert.equal(rows.length,3,'a position and its matched operations must only occupy one row');
assert.equal(rows[0].state,'open','open public records should appear first');
const done = rows.find(row=>row.position_id==='closed');
assert.equal(done.operation_count,2);
assert.deepEqual(done.operations.map(item=>item.price),[111,101],'merging must retain every matched operation');
assert.equal(done.latest_operation.price,111);
assert.equal(done.entry_price,100,'a recent fill must not replace the cycle entry average');
assert.equal(done.close_price,110,'a recent fill must not replace the cycle close average');
const unmatched = rows.find(row=>row.record_kind==='operation');
assert.equal(unmatched.state,'unknown','unmatched buy is not automatically unclosed');
assert.equal(unmatched.opened_at,null,'a possible addition is not a verified first opening');
assert.equal(unmatched.latest_operation.price,120);
const openingColumns = recordColumns(unmatched);
assert.equal(openingColumns.opened_at,unmatched.latest_operation.time);
assert.equal(openingColumns.entry_price,120);
assert.equal(openingColumns.entry_quantity,1);
assert.equal(openingColumns.entry_is_fill,true);
assert.equal(unmatched.state,'unknown','displaying a fill must not change its verification status');
assert.equal(unmatched.opened_at,null,'display columns must not overwrite cycle evidence');
const cycleColumns = recordColumns(done);
assert.equal(cycleColumns.entry_price,100,'a cycle average must not be overwritten with its latest fill');
assert.equal(cycleColumns.entry_quantity,null,'closed volume must not be invented as opening quantity');
const reduction = mergeRecords(snapshot([], [order('SELL','LONG',start+30000,122)]))[0];
assert.equal(recordColumns(reduction).opened_at,null);
assert.equal(recordColumns(reduction).closed_at,reduction.latest_operation.time);
assert.equal(recordColumns(reduction).close_price,122);
assert.equal(recordColumns(reduction).closed_quantity,1);
assert.equal(reduction.state,'unknown','a reduction fill does not prove the cycle is fully closed');
const both = mergeRecords(snapshot([], [order('BUY','BOTH',start)]))[0];
assert.equal(recordColumns(both).opened_at,null);
assert.equal(recordColumns(both).closed_at,null);

const overlapping = position('overlap','Long','All Closed',start+10000,start+25000,start+25000);
const ambiguous = mergeRecords(snapshot([closed,overlapping],[order('SELL','LONG',start+18000)]));
assert.equal(ambiguous.length,3);
assert.equal(ambiguous.filter(row=>row.record_kind==='operation')[0].state,'unknown','overlapping cycles must not be guessed');
assert(ambiguous.filter(row=>row.record_kind==='position').every(row=>row.operation_count===0));

const short = position('short','Short','All Closed',start+10000,start+20000,start+20000);
const hedged = mergeRecords(snapshot([closed,short],[order('BUY','SHORT',start+15000),order('BUY','BOTH',start+15000)]));
assert.equal(hedged.find(row=>row.position_id==='short').operation_count,1);
assert.equal(hedged.find(row=>row.position_id==='closed').operation_count,0);
assert.equal(hedged.find(row=>row.record_kind==='operation').state,'unknown');

const newVersion = {...open,updated_ms:start+8000,entry_price:99};
const deduped = mergeRecords(snapshot([open,newVersion],[]));
assert.equal(deduped.length,1);
assert.equal(deduped[0].entry_price,99);
assert.equal(mergeRecords(snapshot([], [order('BUY','LONG',start)]))[0].state,'unknown','hidden or unavailable position data must not manufacture open status');
assert.deepEqual(mergeRecords(null),[]);

const project = (positions, orders) => reconstructHoldings(mergeRecords(snapshot(positions, orders)));
const buy = (offset, price, qty) => order('BUY','LONG',start + offset,price,qty);
const sell = (offset, price, qty) => order('SELL','LONG',start + offset,price,qty);
const fills = [buy(0,100,2), buy(1000,130,1), sell(2000,150,1), buy(3000,125,1)];
const [estimate] = project([], [fills[2], fills[0], fills[3], fills[1]]);
assert.equal(estimate.status,'推算持仓');
assert.equal(estimate.remaining_quantity,3);
assert.equal(estimate.entry_price,115,'reduce at 150 without altering the 110 basis, then add 1 at 125');
assert.equal(estimate.closed_quantity,1);
assert.equal(estimate.close_price,150);
assert.deepEqual(estimate.operations,[...fills].reverse());

const [reopened, flat] = project([], [...fills, sell(4000,160,3), buy(5000,92,1)]);
assert.equal(reopened.state,'open');
assert.equal(reopened.remaining_quantity,1);
assert.equal(reopened.entry_price,92,'start a fresh basis after closing to zero');
assert.equal(flat.state,'closed');
assert.equal(flat.status,'推算已平仓');
assert.equal(flat.entry_quantity,4);
assert.equal(flat.entry_price,113.75,'the closed record shows the average of the opening fills');
assert.equal(flat.close_price,157.5);
assert.equal(flat.operation_count,5);
assert.equal(project([], [buy(0,100,0.1), buy(1,100,0.2), sell(2,101,0.3)])[0].state,'closed','fractional fills must match at zero despite floating-point noise');
assert.equal(project([], [buy(0,100,1), sell(1,110,1.5)]).filter(row => row.state === 'open').length,0,'a truncated cycle must not invent a reverse position');
assert.equal(project([], [sell(0,110,1)])[0].state,'unknown','an isolated reduction does not establish a remaining size');
assert.equal(project([], [buy(0,100,1), buy(1,null,1)])[0].entry_price,null,'an unknown execution price must not invent the average');
assert(project([], [buy(0,100,1), order('SELL','SHORT',start,110,2), order('BUY','BOTH',start)]).some(row => row.direction === '空' && row.remaining_quantity === 2));
assert.equal(project([], [buy(0,100,1), order('SELL','SHORT',start,110,2)]).length,2);
assert.equal(project([closed], [buy(9999,120,10), buy(10000,101,1), buy(30000,90,1)]).filter(row => row.state === 'open')[0].remaining_quantity,1,'official closure must reset old fills');
assert.equal(project([closed,overlapping], [buy(18000,111,1)]).filter(row => row.state === 'open').length,0,'ambiguous fills before a later official close must not resurface');

const [declared] = project([open], [buy(0,100,3), sell(2000,155,2), buy(6000,120,1)]);
assert.equal(declared.position_id,'partial','a later addition folds into the one official position');
assert.equal(declared.remaining_quantity,2);
assert.equal(declared.entry_price,110);
assert.equal(declared.close_price,155);
assert.equal(declared.operation_count,3);
assert.equal(project([open], [buy(1000,100,3)])[0].remaining_quantity,undefined,'missing the original opening prevents inference of official remaining size');
const uncertain = position('uncertain','Long','unexpected',start,null,start+1000);
assert.equal(project([uncertain], [buy(0,100,3)])[0].status,'推算持仓');
assert.equal(project([uncertain], [buy(1000,100,3),sell(2000,120,2)])[0].remaining_quantity,1);
assert.equal(project([uncertain], [buy(0,100,3), sell(1000,120,3)])[0].status,'推算已平仓');

const lateFill = normalizeOrder({symbol:'ANTUSDT', baseAsset:'ANT', quoteAsset:'USDT', side:'SELL',
  positionSide:'SHORT', orderTime:start, orderUpdateTime:start+3000, avgPrice:111.0505026, executedQty:450.24});
const activity = tradeActivity([buy(1000,100,1), lateFill, sell(2000,110,1), buy(9000,100,0), order('BUY','BOTH',start)]);
assert.deepEqual(activity.map(row => row.kind),['open','close','open','unknown']);
assert.deepEqual(activity.map(row => row.action),['开空','平多','开多','买入（开平待确认）']);
assert.equal(activity[0].time,lateFill.updated_at);
assert.equal(activity[0].value.toFixed(2),'49999.38','use the source precision when calculating total value');
assert.equal(activity[1].time,sell(2000,110,1).time);
assert.equal(tradeActivity([buy(0,null,1)])[0].value,null);

const oneWay = (symbol,side,offset,qty,pnl=0) => normalizeOrder({
  symbol,side,positionSide:'BOTH',orderTime:start+offset,orderUpdateTime:start+offset,
  avgPrice:100,executedQty:qty,totalPnl:pnl
});
const zec = [oneWay('ZECUSDT','SELL',4000,82.761),oneWay('ZECUSDT','SELL',3000,79.798)];
const btc = [oneWay('BTCUSDT','BUY',2000,5.746),oneWay('BTCUSDT','BUY',1000,5.76)];
const tqqq = oneWay('TQQQUSDT','SELL',5000,2203.16,3740.91366454);
const closeShort = oneWay('ETHUSDT','BUY',6000,2,-1);
const flatPnl = oneWay('SOLUSDT','SELL',7000,2);
const unknown = oneWay('XAUUSDT','BUY',8000,1);
const sol = {...position('sol','Long','All Closed',start,start+7001,start+7001),symbol:'SOLUSDT'};
const tqqqPosition = {...position('tqqq','Long','Partially Closed',start,null,start+5000),symbol:'TQQQUSDT'};
const currentPositions = {status:'ok',fetched_at:new Date(start+9000).toISOString(),rows:[
  {symbol:'ZECUSDT',direction:'空',position_side:'BOTH',remaining_quantity:162.559},
  {symbol:'BTCUSDT',direction:'多',position_side:'BOTH',remaining_quantity:11.506},
]};
const oneWayActivity = tradeActivity([...btc,...zec,tqqq,closeShort,flatPnl,unknown],
  {positions:[sol,tqqqPosition],currentPositions});
assert.deepEqual(oneWayActivity.map(row => row.action),
  ['买入（开平待确认）','平多','含平空（开仓待确认）','平多','开空','开空','开多','开多']);
assert.equal(oneWayActivity[1].evidence,'币安仓位历史','zero-profit closing can be identified from position records');
assert.equal(oneWayActivity[3].evidence,'币安仓位历史');
assert.equal(tradeActivity(zec.slice(0,1),{currentPositions})[0].kind,'unknown','an incomplete series cannot establish an opening');
assert(tradeActivity(zec,{currentPositions:{...currentPositions,fetched_at:new Date(start+3500).toISOString()}})
  .every(row => row.kind === 'unknown'),'do not use a snapshot that predates the latest trade');
assert.equal(tradeActivity([unknown],{positions:[{...sol,symbol:unknown.symbol}]})[0].kind,'unknown','ignore already closed intervals');

const reversalTime = start+10000;
const flipped = oneWay('BTCUSDT','SELL',10000,2,1);
const oldLong = {...position('old-long','Long','All Closed',start,reversalTime+1,reversalTime),symbol:'BTCUSDT'};
const newShort = {...position('new-short','Short','Partially Closed',reversalTime,null,reversalTime+3000),symbol:'BTCUSDT'};
const [reversal] = tradeActivity([flipped],{positions:[oldLong,newShort]});
assert.equal(reversal.kind,'reverse');
assert.equal(reversal.action,'平多并开空');
assert.equal(reversal.quantity,2,'retain a single transaction with its original quantity');
const [onlyPnl] = tradeActivity([flipped]);
assert.equal(onlyPnl.kind,'partial-close');
assert.equal(onlyPnl.action,'含平多（开仓待确认）');
const nearby = oneWay('BTCUSDT','SELL',9999,1);
assert.deepEqual(tradeActivity([flipped,nearby],{positions:[oldLong,newShort]}).map(row => row.kind),
  ['partial-close','unknown'],'do not tie a reversal to one of several nearly simultaneous executions');
const [reverseLong] = tradeActivity([oneWay('BTCUSDT','BUY',10000,2)],{
  positions:[{...oldLong,direction:'空'},{...newShort,direction:'多'}]
});
assert.equal(reverseLong.action,'平空并开多','a break-even reversal can still have both position records');
console.log('copy records: weighted averages, reductions, full closes, reopens, hedge isolation, official boundaries and incomplete histories passed');
