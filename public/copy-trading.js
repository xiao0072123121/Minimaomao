import {estimateUnrealized,mergeRecords,reconstructHoldings,tradeActivity} from './copy-trading-records.js?v=20261204-reversal-labels';

(() => {
  'use strict';
  const root = document.getElementById('view-copy-trading');
  if (!root) return;
  const byId = id => root.querySelector('#copy-' + id);
  const button = byId('refresh');
  const filter = byId('symbol-filter');
  const actionFilter = byId('action-filter');
  const traderSelect = byId('trader-select');
  const moreTrades = byId('more-trades');
  const collapseTrades = byId('collapse-trades');
  const tradeBatchSize = 20;
  const traderStates = new Map();
  let selectedId = traderSelect.value;
  let snapshot = null;
  let history = null;
  let readingHistory = false;
  let tradeLimit = tradeBatchSize;
  const weekMs = 7 * 86400000;
  let pending = false;
  let timer = null;
  let lastCheckedAt = 0;
  let requestSequence = 0;
  let requestController = null;
  let statusMessage = '';
  let statusWarning = false;
  const priceInterval = 15000;
  let pricedRows = [];
  let prices = new Map();
  let priceSnapshotTime = 0;
  let pricesTimer;
  let pricesRequest;
  let pricesKey = '';
  let lastPriceAttempt = 0;
  const active = () => root.classList.contains('active') && !document.hidden;
  function schedule() { clearTimeout(timer); if (active()) timer = setTimeout(refresh, Math.max(0, 120000 - (Date.now() - lastCheckedAt))); }
  function activate() {
    clearTimeout(timer);
    checkPrices();
    if (!active()) return;
    if (!snapshot || Date.now() - lastCheckedAt >= 120000) refresh();
    else schedule();
  }
  const number = value => value == null || !Number.isFinite(Number(value)) ? '—' :
    Number(value).toLocaleString('en-US', {maximumFractionDigits: 10});
  const pnlFormat = new Intl.NumberFormat('en-US', {minimumFractionDigits:2, maximumFractionDigits:2, signDisplay:'exceptZero'});
  const formatPnl = (value, quote) => value == null ? '—' : [pnlFormat.format(value),quote].filter(Boolean).join(' ');
  function paintPrices() {
    const fresh = priceSnapshotTime >= Date.now() - 45000;
    for (const {holding, priceCell} of pricedRows) {
      const quote = fresh ? prices.get(holding.symbol) : null;
      const price = quote?.price ?? null;
      priceCell.textContent = number(price);
      priceCell.title = quote ? '币安最新成交价 · ' + new Date(quote.time).toLocaleString('sv-SE', {timeZone:'Asia/Shanghai'}) + '（北京时间）' : '';
      if (snapshot?.current_positions.status === 'hidden') {
        const pnlCell = priceCell.parentElement.querySelector('.copy-holding-pnl');
        const pnl = estimateUnrealized(holding, price);
        pnlCell.textContent = formatPnl(pnl?.value, pnl?.quote);
        pnlCell.classList.toggle('metric-positive', pnl?.value >= .005);
        pnlCell.classList.toggle('metric-negative', pnl?.value <= -.005);
      }
    }
  }
  function stopPrices() {
    clearTimeout(pricesTimer);
    pricesRequest?.abort();
    pricesRequest = null;
    pricesKey = '';
  }
  function checkPrices() {
    clearTimeout(pricesTimer);
    if (!active() || !pricedRows.length) {
      stopPrices();
      return;
    }
    const symbols = [...new Set(pricedRows.map(({holding}) => holding.symbol))]
      .filter(symbol => /^[\p{L}\p{N}_-]{1,32}$/u.test(symbol)).sort();
    if (!symbols.length) {
      stopPrices();
      return;
    }
    const key = symbols.join(',');
    paintPrices();
    if (key === pricesKey) {
      if (pricesRequest) return;
      const wait = lastPriceAttempt + priceInterval - Date.now();
      if (wait > 0) {
        pricesTimer = setTimeout(checkPrices, wait);
        return;
      }
    }
    refreshPrices(key);
  }
  async function refreshPrices(key) {
    pricesRequest?.abort();
    const controller = new AbortController();
    pricesRequest = controller;
    pricesKey = key;
    lastPriceAttempt = Date.now();
    const timeout = setTimeout(() => controller.abort(), 9000);
    try {
      const response = await fetch('./api/copy-trading/prices?' + new URLSearchParams({symbols:key}), {signal:controller.signal, cache:'no-store'});
      if (!response.ok) return;
      const data = await response.json();
      if (pricesRequest !== controller || !Array.isArray(data.prices)) return;
      const symbols = new Set(key.split(','));
      const latestTime = Date.now() + 5000;
      priceSnapshotTime = Number.isSafeInteger(data.snapshot_time) && data.snapshot_time <= latestTime ? data.snapshot_time : 0;
      prices = new Map(data.prices.filter(quote => quote && symbols.has(quote.symbol) && Number.isFinite(quote.price) &&
        quote.price > 0 && Number.isSafeInteger(quote.time) && quote.time > 0 && quote.time <= latestTime).map(quote => [quote.symbol, quote]));
    } catch (_) {
      // The previous snapshot expires if the price request keeps failing.
    } finally {
      clearTimeout(timeout);
      if (pricesRequest === controller) {
        pricesRequest = null;
        checkPrices();
      }
    }
  }
  function cell(row, value, className = '') {
    const td = document.createElement('td');
    if (value instanceof Node) td.append(value);
    else td.textContent = value == null || value === '' ? '—' : value;
    td.className = className;
    row.append(td);
  }
  function holdingsTable(rows, values, message) {
    const body = byId('holdings-body');
    const fragment = document.createDocumentFragment();
    pricedRows = [];
    for (const item of rows) {
      const row = document.createElement('tr');
      for (const value of values(item)) cell(row, ...value);
      pricedRows.push({holding:item, priceCell:row.querySelector('.copy-holding-price')});
      fragment.append(row);
    }
    if (!rows.length) {
      const row = document.createElement('tr');
      row.className = 'empty-row';
      cell(row, message);
      row.firstChild.colSpan = body.parentElement.tHead.rows[0].cells.length;
      fragment.append(row);
    }
    body.replaceChildren(fragment);
    checkPrices();
  }
  function renderTrades(trades, message) {
    const container = byId('trades');
    if (!trades.length) {
      const empty = document.createElement('p');
      empty.className = 'copy-trade-empty';
      empty.textContent = message;
      container.replaceChildren(empty);
      return;
    }
    const dates = new Map();
    const fragment = document.createDocumentFragment();
    const withUnit = (value, unit) => unit && value !== '—' ? `${value} ${unit}` : value;
    for (const trade of trades) {
      const date = trade.time?.slice(0, 10) || '时间待确认';
      if (!dates.has(date)) {
        const heading = document.createElement('h3');
        heading.className = 'copy-trade-date';
        heading.textContent = date;
        const list = document.createElement('ul');
        list.className = 'copy-trade-list';
        list.setAttribute('aria-label', date);
        dates.set(date, list);
        fragment.append(heading, list);
      }
      const item = document.createElement('li');
      item.className = 'copy-trade';
      item.dataset.symbol = trade.symbol;
      item.dataset.action = trade.kind;
      const summary = document.createElement('div');
      summary.className = 'copy-trade-summary';
      const time = document.createElement('time');
      if (trade.time) time.dateTime = trade.time.replace(' ', 'T') + '+08:00';
      time.textContent = trade.time?.slice(11) || '时间待确认';
      const action = document.createElement('span');
      action.className = 'copy-trade-action';
      action.dataset.side = trade.side || '';
      action.textContent = trade.action;
      if (trade.evidence) action.title = trade.evidence;
      const contract = document.createElement('strong');
      const perpetual = trade.base_asset && trade.quote_asset && trade.symbol === trade.base_asset + trade.quote_asset;
      contract.textContent = trade.symbol === '—' ? '合约待确认' : `${trade.symbol} ${perpetual ? '永续合约' : '合约'}`;
      summary.append(time, action, contract);

      const stats = document.createElement('dl');
      stats.className = 'copy-trade-stats';
      const value = Number.isFinite(trade.value) && trade.value >= .005
        ? trade.value.toLocaleString('en-US', {minimumFractionDigits:2, maximumFractionDigits:2})
        : number(trade.value);
      for (const [label, data] of [
        ['成交均价', withUnit(number(trade.price > 0 ? trade.price : null), trade.quote_asset)],
        ['成交数量', withUnit(number(trade.quantity), trade.base_asset)],
        ['总价值', withUnit(value, trade.quote_asset)],
      ]) {
        const stat = document.createElement('div');
        const term = document.createElement('dt');
        term.textContent = label;
        const amount = document.createElement('dd');
        amount.textContent = data;
        stat.append(term, amount);
        stats.append(stat);
      }
      item.append(summary, stats);
      dates.get(date).append(item);
    }
    container.replaceChildren(fragment);
  }
  function showEmpty(count, message) {
    byId('holdings-count').textContent = count;
    holdingsTable([], null, message);
  }
  function renderHistory() {
    const available = history && history.status !== 'unavailable';
    const orders = available ? history.rows : snapshot?.orders.rows || [];
    const now = Date.now();
    const cutoff = now - weekMs;
    const action = actionFilter.value;
    const symbol = filter.value;
    const activity = tradeActivity(orders, {
      positions:snapshot?.positions?.status === 'ok' ? snapshot.positions.rows : [],
      currentPositions:history?.status === 'ok' ? snapshot?.current_positions : null,
    });
    const relatedActions = {reverse:['open','close'], 'partial-close':['close','unknown']};
    const trades = activity.filter(trade => trade.timeMs >= cutoff && trade.timeMs <= now &&
      (!symbol || trade.symbol === symbol) && (!action || trade.kind === action || relatedActions[trade.kind]?.includes(action)));
    const visible = trades.slice(0, tradeLimit);
    const remaining = trades.length - visible.length;
    const expanded = visible.length > tradeBatchSize;
    const state = readingHistory ? '正在补齐' : history?.status === 'stale' ? '保留上次记录'
      : history?.status === 'partial' || !available && orders.length ? '仅显示已取得的记录'
      : !available ? '暂未取得记录' : '';
    const count = byId('records-count');
    const total = number(trades.length);
    count.textContent = `最近 7 天 · ${remaining ? `显示 ${visible.length} / ${total}` : total} 笔 · 北京时间${state ? ' · ' + state : ''}`;
    count.classList.toggle('copy-warning', !readingHistory && !!state);
    moreTrades.parentElement.hidden = remaining === 0 && !expanded;
    moreTrades.hidden = remaining === 0;
    collapseTrades.hidden = !expanded;
    moreTrades.textContent = remaining > 0 ? `更多（剩余 ${number(remaining)} 笔）` : '更多';
    renderTrades(visible, readingHistory ? '正在读取近 7 天的交易记录…'
      : !available || history.status === 'partial' ? '近 7 天的记录暂未读全'
      : '最近 7 天内，当前筛选范围暂无交易记录');
    return activity;
  }
  function sectionState(id, data, label) {
    const state = byId(id);
    if (data.status === 'hidden') {
      state.textContent = `${label}：带单员未公开`;
      state.classList.remove('copy-warning');
      return;
    }
    state.textContent = `${label}：${data.status === 'ok' ? '已获取' : data.status === 'stale' ? '刷新失败，保留上次记录' : '数据暂不可用'} · ${data.fetched_at ? '获取于 ' + new Date(data.fetched_at).toLocaleString('sv-SE', {timeZone:'Asia/Shanghai'}) : '尚无成功记录'}${data.status !== 'ok' && data.error ? ' · ' + data.error : ''}`;
    state.classList.toggle('copy-warning', data.status !== 'ok');
  }
  function setStatus(message, warning = false) {
    statusMessage = message;
    statusWarning = warning;
    byId('refresh-state').textContent = message;
    byId('refresh-state').classList.toggle('copy-warning', warning);
  }
  function remember() {
    traderStates.set(selectedId, {snapshot, history, lastCheckedAt, symbol:filter.value, action:actionFilter.value, message:statusMessage, warning:statusWarning});
  }
  function updateRegistry(traders) {
    if (!Array.isArray(traders) || traders.length > 16 || !traders.some(trader => trader?.id === selectedId)) return;
    if (traders.some(trader => !/^\d{10,24}$/.test(trader?.id) || typeof trader.name !== 'string')) return;
    traderSelect.replaceChildren(...traders.map(trader => new Option(trader.name, trader.id)));
    traderSelect.value = selectedId;
  }
  function present(symbol = filter.value, action = actionFilter.value) {
    const profile = snapshot?.profile.data;
    const name = profile?.nickname || traderSelect.selectedOptions[0]?.textContent || selectedId;
    byId('trader-name').textContent = name;
    byId('trader-description').textContent = `组合 ${selectedId} · 公开操作 · 北京时间 · 每2分钟检查更新`;
    byId('trader-source').href = `https://www.binance.bh/zh-CN/copy-trading/lead-details/${selectedId}?timeRange=30D`;
    if (profile?.nickname) traderSelect.selectedOptions[0].textContent = profile.nickname;
    const historicalPositions = snapshot?.current_positions?.status === 'hidden' ? (snapshot.positions?.rows || []) : [];
    const symbols = [...new Set([...(snapshot?.orders.rows || []), ...(snapshot?.current_positions?.rows || []),
      ...historicalPositions, ...(history?.rows || [])].map(row => row.symbol))].sort();
    filter.replaceChildren(new Option('全部品种', ''), ...symbols.map(value => new Option(value, value)));
    if (symbols.includes(symbol)) filter.value = symbol;
    filter.disabled = !snapshot && !history;
    actionFilter.value = action;
    actionFilter.disabled = !snapshot && !history;
    if (!snapshot) {
      byId('holdings-pnl-title').textContent = '未实现盈亏';
      byId('holdings-note').textContent = '公开持仓由币安提供。';
      for (const section of ['orders', 'positions']) {
        byId(section + '-state').textContent = '尚未取得这位带单员的记录';
        byId(section + '-state').classList.remove('copy-warning');
      }
      showEmpty('等待读取', '等待读取当前带单员记录');
      renderHistory();
      return;
    }
    render();
  }
  function render() {
    const recent = renderHistory();
    if (!snapshot) return;
    const symbol = filter.value;
    const positions = snapshot.current_positions;
    const hidden = positions.status === 'hidden';
    const canCheckHoldings = snapshot.orders.status === 'ok' && snapshot.positions?.status === 'ok';
    const estimates = hidden && canCheckHoldings
      ? reconstructHoldings(mergeRecords(snapshot)).filter(row => row.state === 'open')
      : [];
    const holdings = (hidden ? estimates : positions.rows).filter(row => !symbol || row.symbol === symbol);
    const holdingStatus = {ok:`币安公开持仓 ${holdings.length} 条`,
      hidden:canCheckHoldings ? `带单员未公开持仓 · 按公开记录核对 ${holdings.length} 条` : '带单员未公开持仓 · 核对所需记录暂不可用',
      unavailable:'公开持仓暂不可用'};
    byId('holdings-count').textContent = holdingStatus[positions.status];
    byId('holdings-pnl-title').textContent = hidden ? '预估盈亏' : '未实现盈亏';
    byId('holdings-note').textContent = hidden
      ? '持仓根据近期成交与仓位历史核对。加仓按数量加权计算均价，减仓扣减数量。记录不足时，无法核对的数值显示“—”。'
      : '持仓和未实现盈亏取自币安公开仓位。当前价格取币安最新成交价，每 15 秒检查。币安未提供的字段显示“—”。';
    const activity = row => {
      const side = row.direction === '多' ? 'LONG' : 'SHORT';
      const operation = hidden ? row.latest_operation : recent.find(order => order.symbol === row.symbol &&
        (order.position_side === side || order.position_side === 'BOTH'));
      const hasReduction = hidden && row.closed_quantity > 0;
      if (!operation && !hasReduction) return '—';
      const details = document.createElement('details');
      const summary = document.createElement('summary');
      const operations = row.operations ?? (operation ? [operation] : []);
      summary.textContent = operation
        ? operations.length > 1 ? `${operation.action}\n共 ${operations.length} 笔操作，点击展开` : operation.action
        : '查看已平部分';
      if (operation?.evidence) summary.title = operation.evidence;
      details.append(summary);
      if (hasReduction) {
        const closed = document.createElement('p');
        closed.textContent = `已平数量 ${number(row.closed_quantity)} · 已平部分均价 ${number(row.close_price)}`;
        details.append(closed);
      }
      for (const fill of operations) {
        const item = document.createElement('p');
        item.textContent = `${fill.action} · ${fill.time || '时间待确认'}\n价格 ${number(fill.price)} · 数量 ${number(fill.quantity)}`;
        details.append(item);
      }
      return details;
    };
    holdingsTable(holdings, row => {
      const directionClass = row.direction === '多' ? 'copy-long' : 'copy-short';
      const pnl = document.createElement('span');
      pnl.textContent = formatPnl(row.unrealized_pnl,row.quote_asset);
      if (row.mark_price > 0) pnl.title = '币安仓位标记价格 ' + number(row.mark_price);
      const pnlClass = row.unrealized_pnl >= .005 ? 'metric-positive' : row.unrealized_pnl <= -.005 ? 'metric-negative' : '';
      return [
        [`${row.symbol} / ${row.direction}`, `copy-holding-symbol ${directionClass}`],
        [number(row.entry_price)],
        ['—', 'copy-holding-price'],
        [number(row.remaining_quantity)],
        [pnl, `copy-holding-pnl ${pnlClass}`],
        [row.opened_at || '—', 'copy-holding-time'],
        [activity(row), 'copy-activity'],
      ];
    }, positions.status === 'ok' ? (symbol ? '当前品种暂无公开持仓' : '币安当前公开持仓为空')
      : hidden && canCheckHoldings ? '近期公开记录中暂无可核对的持仓' : holdingStatus[positions.status]);
    sectionState('orders-state', snapshot.orders, '操作记录');
    if (hidden && snapshot.positions) {
      sectionState('positions-state', snapshot.positions, '仓位历史');
    } else sectionState('positions-state', positions, '公开持仓');
  }
  async function refreshHistory(portfolioId, sequence, signal) {
    readingHistory = true;
    renderHistory();
    try {
      const url = './api/copy-trading/trades?portfolio_id=' + encodeURIComponent(portfolioId);
      for (let attempt = 0; attempt < 5 && !signal.aborted && sequence === requestSequence; attempt++) {
        const response = await fetch(url, {cache:'no-store', signal});
        if (!response.ok) throw new Error('读取失败');
        const data = await response.json();
        if (sequence !== requestSequence) return;
        if (data.portfolio_id !== portfolioId || !Array.isArray(data.rows)) throw new Error('历史记录暂不可用');
        if (data.status !== 'unavailable') history = data;
        else if (history?.status === 'ok') history = {...history, status:'stale'};
        if (!Number.isFinite(data.retry_after_ms) || data.retry_after_ms < 0 || data.retry_after_ms > 10000) break;
        present();
        if (data.retry_after_ms && attempt < 4) await new Promise(resolve => setTimeout(resolve, data.retry_after_ms));
      }
    } catch (_) {
      if (sequence !== requestSequence) return;
      if (history?.status === 'ok') history = {...history, status:'stale'};
    } finally {
      if (sequence === requestSequence) {
        readingHistory = false;
        present();
      }
    }
  }
  async function refresh() {
    if (pending || !active()) return;
    pending = true;
    button.disabled = true;
    const portfolioId = selectedId;
    const sequence = ++requestSequence;
    const controller = new AbortController();
    requestController = controller;
    const timeout = setTimeout(() => controller.abort(), 65000);
    byId('refresh-state').textContent = '正在检查最新记录…';
    const weekRequest = refreshHistory(portfolioId, sequence, controller.signal);
    try {
      const response = await fetch('./api/copy-trading?portfolio_id=' + encodeURIComponent(portfolioId), {cache: 'no-store', signal: controller.signal});
      if (!response.ok) throw new Error('读取失败');
      const data = await response.json();
      if (sequence !== requestSequence || portfolioId !== selectedId) return;
      if (data.portfolio_id !== portfolioId) throw new Error('带单员身份不匹配');
      if (!Array.isArray(data.orders?.rows) || !data.profile || !Array.isArray(data.current_positions?.rows) ||
          !['ok','hidden','unavailable'].includes(data.current_positions.status)) throw new Error('数据结构异常');
      for (const name of ['orders', 'profile']) {
        if (data[name].status === 'unavailable' && snapshot?.[name]?.status !== 'unavailable' && snapshot?.[name]?.fetched_at) {
          data[name] = {...snapshot[name], status:'stale', error:data[name].error, diagnostic:data[name].diagnostic};
        }
      }
      snapshot = data;
      updateRegistry(data.traders);
      present();
      const healthy = data.orders.status === 'ok' && data.profile.status === 'ok' && data.current_positions.status !== 'unavailable' &&
        (data.current_positions.status !== 'hidden' || data.positions?.status === 'ok');
      setStatus(healthy ? '记录已读取 · 每2分钟检查更新，币安可能延迟发布' : '部分数据暂不可用或已过期，请查看各列表的获取时间', !healthy);
    } catch (_) {
      if (sequence !== requestSequence || portfolioId !== selectedId) return;
      setStatus(snapshot ? '刷新失败，操作记录的获取时间未更新' : '暂时无法读取这位带单员的记录，请稍后刷新', true);
      if (snapshot) {
        snapshot = {...snapshot,current_positions:{status:'unavailable',rows:[]}};
        present();
      } else {
        for (const section of ['orders', 'positions']) {
          byId(section + '-state').textContent = '尚未取得数据';
        }
        showEmpty('尚未取得数据', '暂时无法读取记录');
      }
    } finally {
      await weekRequest;
      clearTimeout(timeout);
      if (sequence !== requestSequence || portfolioId !== selectedId) return;
      requestController = null;
      pending = false;
      button.disabled = false;
      lastCheckedAt = Date.now();
      remember();
      schedule();
    }
  }
  moreTrades.addEventListener('click', () => {
    const firstNewIndex = tradeLimit;
    tradeLimit += tradeBatchSize;
    renderHistory();
    const firstNewTrade = byId('trades').querySelectorAll('.copy-trade')[firstNewIndex];
    if (firstNewTrade) {
      firstNewTrade.tabIndex = -1;
      firstNewTrade.focus();
    }
  });
  collapseTrades.addEventListener('click', () => {
    tradeLimit = tradeBatchSize;
    renderHistory();
    moreTrades.focus();
  });
  for (const control of [filter, actionFilter]) {
    control.addEventListener('change', () => {
      tradeLimit = tradeBatchSize;
      render();
      remember();
    });
  }
  traderSelect.addEventListener('change', () => {
    remember();
    requestController?.abort();
    requestSequence += 1;
    pending = false;
    button.disabled = false;
    selectedId = traderSelect.value;
    const saved = traderStates.get(selectedId);
    snapshot = saved?.snapshot || null;
    history = saved?.history || null;
    readingHistory = false;
    tradeLimit = tradeBatchSize;
    lastCheckedAt = saved?.lastCheckedAt || 0;
    present(saved?.symbol || '', saved?.action || '');
    setStatus(saved?.message || '等待读取这位带单员的记录', saved?.warning || false);
    activate();
  });
  button.addEventListener('click', refresh);
  window.addEventListener('app-view-change', activate);
  window.addEventListener('pageshow', activate);
  document.addEventListener('visibilitychange', activate);
  window.addEventListener('pagehide', () => { clearTimeout(timer); stopPrices(); });
  present();
  activate();
})();
