// A public operation has no position ID. Official matching uses a bounded
// position interval. Estimates from unmatched operations are kept separate.
function ms(value, display) {
  if (value != null && Number.isFinite(Number(value)) && Number(value) > 0) return Number(value);
  if (typeof display !== 'string' || !/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(display)) return null;
  const parsed = Date.parse(display.replace(' ', 'T') + '+08:00');
  return Number.isFinite(parsed) ? parsed : null;
}

function orderEffect(order) {
  if (order.position_side === 'LONG') return ({BUY:1, SELL:-1})[order.side];
  if (order.position_side === 'SHORT') return ({SELL:1, BUY:-1})[order.side];
  return undefined;
}

export function estimateUnrealized(row, currentPrice) {
  const quote = row.symbol?.match(/(USDT|USDC)(?:_\d{6})?$/)?.[1];
  const side = ({多:1, 空:-1})[row.direction];
  if (!quote || !side || ![row.entry_price, row.remaining_quantity, currentPrice].every(value => Number.isFinite(value) && value > 0)) return null;
  const value = (currentPrice - row.entry_price) * row.remaining_quantity * side;
  return Number.isFinite(value) ? {value, quote} : null;
}

function historicalActions(trade, positions) {
  const started = ms(trade.time_ms, trade.time);
  const filled = trade.timeMs;
  const openingDirection = trade.side === 'BUY' ? '多' : '空';
  const actions = new Set();
  let openedAtFill = false, closedAtFill = false;
  for (const position of positions) {
    if (position.symbol !== trade.symbol || !['多', '空'].includes(position.direction)) continue;
    const opened = position.opened_ms;
    const ended = position.state === 'closed' ? position.closed_ms : position.state === 'open' ? position.updated_ms : null;
    if (opened > 0 && position.direction === openingDirection && Math.abs(opened - filled) <= 1) openedAtFill = true;
    if (ended > 0 && position.direction !== openingDirection && position.state === 'closed' &&
        Math.abs(ended - filled) <= 1) closedAtFill = true;
    if (!(opened > 0 && ended >= opened)) continue;
    if (started >= opened - 1 && filled <= ended + 1) {
      if (position.direction === openingDirection && filled < ended - 1) actions.add('开' + position.direction);
      if (position.direction !== openingDirection && (started > opened + 1 || filled >= ended - 1)) actions.add('平' + position.direction);
    }
  }
  return {actions,reversal:openedAtFill && closedAtFill};
}

function currentOpeningTrades(trades, section) {
  const openings = new Set();
  const fetchedAt = Date.parse(section?.fetched_at);
  if (section?.status !== 'ok' || !Number.isFinite(fetchedAt)) return openings;
  for (const position of section.rows) {
    if (position.position_side !== 'BOTH') continue;
    const side = position.direction === '多' ? 'BUY' : 'SELL';
    const group = trades.filter(trade => trade.symbol === position.symbol);
    if (group[0]?.timeMs > fetchedAt) continue;
    const run = [];
    let quantity = 0;
    for (const trade of group) {
      if (trade.position_side !== 'BOTH' || trade.side !== side || trade.realized_pnl !== 0) break;
      run.push(trade);
      quantity += trade.quantity;
    }
    // Only use an uninterrupted run which accounts for the entire disclosed position.
    if (run.length && sameQuantity(quantity, position.remaining_quantity)) {
      for (const trade of run) openings.add(trade);
    }
  }
  return openings;
}

export function tradeActivity(orders, {positions = [], currentPositions} = {}) {
  const trades = orders.filter(order => Number.isFinite(order.quantity) && order.quantity > 0).map(order => {
    const time = order.updated_at || order.time;
    const timeMs = ms(order.updated_ms, order.updated_at) ?? ms(order.time_ms, order.time) ?? 0;
    const value = Number.isFinite(order.price) && order.price > 0 ? order.price * order.quantity : null;
    return {...order, time, timeMs, value};
  }).sort((a, b) => b.timeMs - a.timeMs);
  const openings = currentOpeningTrades(trades, currentPositions);
  return trades.map(trade => {
    const effect = orderEffect(trade);
    let action, evidence, kind;
    if (effect) {
      action = (effect === 1 ? '开' : '平') + (trade.position_side === 'LONG' ? '多' : '空');
    } else if (trade.position_side === 'BOTH' && ['BUY', 'SELL'].includes(trade.side)) {
      const opening = trade.side === 'BUY' ? '开多' : '开空';
      const closing = trade.side === 'BUY' ? '平空' : '平多';
      const {actions:historical,reversal} = historicalActions(trade, positions);
      const hasRealizedPnl = Number.isFinite(trade.realized_pnl) && trade.realized_pnl !== 0;
      if (reversal && !trades.some(other => other !== trade && other.symbol === trade.symbol && Math.abs(other.timeMs - trade.timeMs) <= 2)) {
        action = `${closing}并${opening}`;
        kind = 'reverse';
        evidence = '成交时间同时对应币安的旧仓平仓与反向开仓';
      } else if (hasRealizedPnl && (reversal || !historical.has(closing))) {
        action = `含${closing}（开仓待确认）`;
        kind = 'partial-close';
        evidence = '可确认包含平仓，公开记录不足以确认是否同时反向开仓';
      } else if (hasRealizedPnl && historical.has(closing) && !historical.has(opening)) {
        action = closing;
        evidence = '币安仓位历史';
      } else if (!reversal && !hasRealizedPnl && historical.size === 1) {
        [action] = historical;
        evidence = '币安仓位历史';
      } else if (!reversal && !historical.size && openings.has(trade)) {
        action = opening;
        evidence = '近期同向成交数量与币安公开持仓一致';
      }
    }
    kind ??= action?.startsWith('开') ? 'open' : action?.startsWith('平') ? 'close' : 'unknown';
    return {...trade, kind, action:action || trade.action || '方向待确认', evidence};
  });
}

// Fill the horizontal columns without relabelling a single addition/reduction
// as a verified cycle opening/closure or replacing a position average.
export function recordColumns(row) {
  const values = {opened_at:row.opened_at,entry_price:row.entry_price,entry_quantity:row.entry_quantity ?? null,
    closed_at:row.closed_at,close_price:row.close_price,closed_quantity:row.closed_quantity,
    entry_is_fill:false,close_is_fill:false};
  if (row.record_kind !== 'operation' || !row.latest_operation) return values;
  const order = row.latest_operation;
  const effect = orderEffect(order);
  if (effect === 1) {
    Object.assign(values,{opened_at:order.time,entry_price:order.price,entry_quantity:order.quantity,entry_is_fill:true});
  } else if (effect === -1) {
    Object.assign(values,{closed_at:order.time,close_price:order.price,closed_quantity:order.quantity,close_is_fill:true});
  }
  return values;
}

export function mergeRecords(snapshot) {
  const positions = snapshot?.positions?.rows || [];
  const orders = snapshot?.orders?.rows || [];
  const unique = new Map();
  for (const [index, position] of positions.entries()) {
    const key = position.position_id ? `${position.position_id}:${position.symbol}:${position.direction}` : `missing:${index}`;
    const previous = unique.get(key);
    if (!previous || (position.updated_ms || 0) > (previous.updated_ms || 0)) unique.set(key,position);
  }
  const rows = [...unique.values()].map((position,index) => {
    // Compatibility with already-open pages. Never infer open from null closed_at.
    const state = position.state || (['已平仓','已全部平仓'].includes(position.status) ? 'closed' : 'unknown');
    const opened = ms(position.opened_ms,position.opened_at);
    const ended = ms(position.closed_ms,position.closed_at);
    const updated = ms(position.updated_ms,position.updated_at);
    return {...position,record_id:'position:'+(position.position_id || index),record_kind:'position',state,
      status:({closed:'已平仓',open:'未平仓',unknown:'待确认'})[state] || '待确认',
      opened_ms:opened,closed_ms:ended,updated_ms:updated,
      latest_operation:null,operations:[],operation_count:0,activity_ms:Math.max(opened || 0,ended || 0,updated || 0)};
  });
  for (const [index,order] of orders.entries()) {
    const direction = ({LONG:'多',SHORT:'空'})[order.position_side];
    const time = ms(order.time_ms,order.time);
    const candidates = direction && time ? rows.filter(row => {
      if (row.record_kind !== 'position' || row.symbol !== order.symbol || row.direction !== direction || !row.opened_ms) return false;
      const end = row.closed_ms || row.updated_ms;
      return end && row.opened_ms <= time && time <= end;
    }) : [];
    if (candidates.length === 1) {
      const row = candidates[0];
      row.operation_count += 1;
      row.operations.push(order);
      if (!row.latest_operation || time > (ms(row.latest_operation.time_ms,row.latest_operation.time) || 0)) row.latest_operation = order;
      row.activity_ms = Math.max(row.activity_ms,time);
    } else {
      rows.push({record_id:'operation:'+index,record_kind:'operation',symbol:order.symbol,direction:direction || '待确认',
        state:'unknown',status:'待确认',partial_closed:false,opened_at:null,opened_ms:null,entry_price:null,
        closed_at:null,closed_ms:null,close_price:null,closed_quantity:null,latest_operation:order,operations:[order],operation_count:1,activity_ms:time || 0});
    }
  }
  for (const row of rows) row.operations.sort((a,b)=>(ms(b.time_ms,b.time) || 0)-(ms(a.time_ms,a.time) || 0));
  return rows.sort(compareRecords);
}

function compareRecords(a, b) {
  return (a.state === 'open' ? 0 : 1) - (b.state === 'open' ? 0 : 1)
    || b.activity_ms - a.activity_ms || a.record_id.localeCompare(b.record_id);
}

function sameQuantity(a, b) {
  return Math.abs(a - b) <= 32 * Number.EPSILON * Math.max(a, b);
}

function addToAverage(average, previousQuantity, price, quantity) {
  if (!Number.isFinite(price) || price <= 0) return null;
  if (!previousQuantity) return price;
  return average === null ? null : average + (price - average) * (quantity / (previousQuantity + quantity));
}

function estimateCycles(operations) {
  const chronological = operations.filter(order => orderEffect(order) && Number.isFinite(order.quantity) && order.quantity > 0)
    .slice().reverse().sort((a, b) => ms(a.time_ms, a.time) - ms(b.time_ms, b.time));
  const cycles = [];
  let cycle = null;
  for (const order of chronological) {
    const time = ms(order.time_ms, order.time);
    if (!time) continue;
    const {quantity, price} = order;
    if (orderEffect(order) === 1) {
      cycle ??= {opened:order, remaining:0, openedQuantity:0, closedQuantity:0, average:null, openingAverage:null, closeAverage:null, operations:[]};
      cycle.average = addToAverage(cycle.average, cycle.remaining, price, quantity);
      cycle.openingAverage = addToAverage(cycle.openingAverage, cycle.openedQuantity, price, quantity);
      cycle.remaining += quantity;
      cycle.openedQuantity += quantity;
    } else {
      if (!cycle) continue;
      const flat = sameQuantity(cycle.remaining, quantity);
      if (!flat && quantity > cycle.remaining) {
        // The visible window is missing size. Leave this sequence as unmatched
        // fills instead of manufacturing a full exit or a reverse position.
        cycle = null;
        continue;
      }
      cycle.closeAverage = addToAverage(cycle.closeAverage, cycle.closedQuantity, price, quantity);
      cycle.remaining = flat ? 0 : cycle.remaining - quantity;
      cycle.closedQuantity += quantity;
    }
    cycle.operations.push(order);
    if (cycle.remaining === 0) {
      cycles.push(cycle);
      cycle = null;
    }
  }
  if (cycle) cycles.push(cycle);
  return cycles;
}

function estimatedRecord(cycle, direction, index) {
  const {opened, average, remaining, openedQuantity, closedQuantity, closeAverage} = cycle;
  const operations = [...cycle.operations].reverse();
  const latest = operations[0];
  const active = remaining > 0;
  return {
    record_id:`estimate:${opened.symbol}:${direction}:${ms(opened.time_ms, opened.time)}:${index}`,
    record_kind:'estimate', symbol:opened.symbol, direction, state:active ? 'open' : 'closed',
    status:active ? '推算持仓' : '推算已平仓', estimated:true, partial_closed:active && closedQuantity > 0,
    opened_at:opened.time, entry_price:active ? average : cycle.openingAverage, entry_quantity:openedQuantity,
    remaining_quantity:remaining, closed_at:active ? null : latest.time,
    close_price:closeAverage, closed_quantity:closedQuantity || null,
    activity_ms:ms(latest.time_ms, latest.time), latest_operation:latest,
    operations, operation_count:operations.length,
  };
}

// Estimate only within a portfolio snapshot, keeping long and short ledgers
// independent. An official full closure bounds the current calculation.
export function reconstructHoldings(records) {
  const groups = new Map();
  for (const row of records) {
    if (row.symbol === '—' || !['多', '空'].includes(row.direction)) continue;
    const key = JSON.stringify([row.symbol, row.direction]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  const consumed = new Set();
  const estimates = [];
  for (const group of groups.values()) {
    const lastClose = Math.max(0, ...group.filter(row => row.state === 'closed').map(row => row.closed_ms || row.updated_ms || 0));
    const anchors = group.filter(row => row.record_kind === 'position' && row.state !== 'closed'
      && !row.closed_ms && row.opened_ms && row.opened_ms >= lastClose);
    if (anchors.length > 1) continue;
    const anchor = anchors[0];
    const unmatched = group.filter(row => row.record_kind === 'operation' && row.activity_ms > lastClose
      && (!anchor || row.activity_ms >= anchor.opened_ms) && orderEffect(row.latest_operation));
    const operations = [...(anchor?.operations || []), ...unmatched.map(row => row.latest_operation)]
      .sort((a, b) => ms(b.time_ms, b.time) - ms(a.time_ms, a.time));
    const cycles = estimateCycles(operations);
    if (anchor) {
      const firstCycle = cycles[0];
      // Without the original opening or all reported reductions, the known
      // position's remaining size cannot be reconstructed from recent fills.
      const closed = anchor.closed_quantity || 0;
      const reductionsCovered = firstCycle && (firstCycle.closedQuantity >= closed || sameQuantity(firstCycle.closedQuantity, closed));
      const covered = reductionsCovered && ms(firstCycle.opened.time_ms, firstCycle.opened.time) === anchor.opened_ms;
      if (!covered || firstCycle.remaining > 0 || anchor.state === 'open') {
        const details = {
          operations, latest_operation:operations[0] || null, operation_count:operations.length,
          activity_ms:Math.max(anchor.activity_ms, ...unmatched.map(row => row.activity_ms)),
        };
        const position = {...anchor, ...details};
        if (anchor.state === 'unknown') Object.assign(position, {state:'open', status:'推算持仓', estimated:true});
        if (reductionsCovered && firstCycle.remaining > 0 && (covered || anchor.state === 'unknown')) {
          Object.assign(position, {
            entry_price:firstCycle.average ?? position.entry_price,
            remaining_quantity:firstCycle.remaining,
            partial_closed:firstCycle.closedQuantity > 0,
            close_price:firstCycle.closeAverage ?? position.close_price,
            closed_quantity:firstCycle.closedQuantity || position.closed_quantity,
          });
        }
        consumed.add(anchor);
        unmatched.forEach(row => consumed.add(row));
        estimates.push(position);
        continue;
      }
      consumed.add(anchor);
    }
    const included = new Set(cycles.flatMap(cycle => cycle.operations));
    for (const row of unmatched) if (included.has(row.latest_operation)) consumed.add(row);
    cycles.forEach((cycle, index) => estimates.push(estimatedRecord(cycle, group[0].direction, index)));
  }
  return [...records.filter(row => !consumed.has(row)), ...estimates].sort(compareRecords);
}
