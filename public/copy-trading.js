import {mergeRecords,reconstructHoldings,recordColumns} from './copy-trading-records.js?v=20261204-holdings';

(() => {
  'use strict';
  const root = document.getElementById('view-copy-trading');
  if (!root) return;
  const byId = id => root.querySelector('#copy-' + id);
  const button = byId('refresh');
  const filter = byId('symbol-filter');
  const statusFilter = byId('status-filter');
  const traderSelect = byId('trader-select');
  const traderStates = new Map();
  let selectedId = traderSelect.value;
  let snapshot = null;
  let pending = false;
  let timer = null;
  let lastCheckedAt = 0;
  let requestSequence = 0;
  let requestController = null;
  let statusMessage = '';
  let statusWarning = false;
  const active = () => root.classList.contains('active') && !document.hidden;
  function schedule() { clearTimeout(timer); if (active()) timer = setTimeout(refresh, Math.max(0, 120000 - (Date.now() - lastCheckedAt))); }
  function activate() {
    clearTimeout(timer);
    if (!active()) return;
    if (!snapshot || Date.now() - lastCheckedAt >= 120000) refresh();
    else schedule();
  }
  const number = value => value == null || !Number.isFinite(Number(value)) ? '—' :
    Number(value).toLocaleString('en-US', {maximumFractionDigits: 10});
  function cell(row, value, className = '') {
    const td = document.createElement('td');
    if (value instanceof Node) td.append(value);
    else td.textContent = value == null || value === '' ? '—' : value;
    td.className = className;
    row.append(td);
  }
  function table(id, rows, values, message) {
    const body = byId(id);
    const fragment = document.createDocumentFragment();
    for (const item of rows) {
      const row = document.createElement('tr');
      if (item.record_id) row.dataset.recordId = item.record_id;
      if (item.operation_count != null) row.dataset.operationCount = item.operation_count;
      for (const value of values(item)) cell(row, ...value);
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
  }
  function showEmpty(count, message) {
    for (const section of ['holdings', 'records']) {
      byId(section + '-count').textContent = count;
      table(section + '-body', [], null, message);
    }
  }
  function sectionState(id, data, label) {
    const state = byId(id);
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
    traderStates.set(selectedId, {snapshot, lastCheckedAt, symbol:filter.value, state:statusFilter.value, message:statusMessage, warning:statusWarning});
  }
  function updateRegistry(traders) {
    if (!Array.isArray(traders) || traders.length > 16 || !traders.some(trader => trader?.id === selectedId)) return;
    if (traders.some(trader => !/^\d{10,24}$/.test(trader?.id) || typeof trader.name !== 'string')) return;
    traderSelect.replaceChildren(...traders.map(trader => new Option(trader.name, trader.id)));
    traderSelect.value = selectedId;
  }
  function present(symbol = filter.value, state = statusFilter.value) {
    const profile = snapshot?.profile.data;
    const name = profile?.nickname || traderSelect.selectedOptions[0]?.textContent || selectedId;
    byId('trader-name').textContent = name;
    byId('trader-description').textContent = `组合 ${selectedId} · 公开操作 · 北京时间 · 每2分钟检查更新`;
    byId('trader-source').href = `https://www.binance.bh/zh-CN/copy-trading/lead-details/${selectedId}?timeRange=30D`;
    if (profile?.nickname) traderSelect.selectedOptions[0].textContent = profile.nickname;
    const symbols = [...new Set([...(snapshot?.orders.rows || []), ...(snapshot?.positions.rows || [])].map(row => row.symbol))].sort();
    filter.replaceChildren(new Option('全部品种', ''), ...symbols.map(value => new Option(value, value)));
    if (symbols.includes(symbol)) filter.value = symbol;
    filter.disabled = !snapshot;
    statusFilter.value = state;
    statusFilter.disabled = !snapshot;
    if (!snapshot) {
      byId('position-visibility').textContent = '等待读取这位带单员的持仓公开状态。';
      for (const section of ['orders', 'positions']) {
        byId(section + '-state').textContent = '尚未取得这位带单员的记录';
        byId(section + '-state').classList.remove('copy-warning');
      }
      showEmpty('等待读取', '等待读取当前带单员记录');
      return;
    }
    byId('position-visibility').textContent = profile?.positionShow === false && snapshot.profile.status === 'ok'
      ? '带单员隐藏了当前持仓，推算结果基于可见成交。'
      : '正在持仓包含公开确认和按成交推算的仓位，数据可能延迟。';
    render();
  }
  function render() {
    if (!snapshot) return;
    const symbol = filter.value;
    const records = reconstructHoldings(mergeRecords(snapshot)).filter(row => !symbol || row.symbol === symbol);
    const holdings = records.filter(row => row.state === 'open');
    const history = records.filter(row => row.state !== 'open');
    const status = statusFilter.value;
    const trades = status ? history.filter(row => row.state === status) : history;
    const closedCount = history.filter(row => row.state === 'closed').length;
    const historyUnavailable = snapshot.orders.status === 'unavailable' && snapshot.positions.status === 'unavailable';
    const estimatedCount = holdings.filter(row => row.estimated).length;
    byId('holdings-count').textContent = historyUnavailable ? '持仓数据暂不可用'
      : `公开确认 ${holdings.length - estimatedCount} · 推算 ${estimatedCount}`;
    byId('records-count').textContent = historyUnavailable ? '交易记录暂不可用'
      : `已平仓 ${closedCount} · 待确认 ${history.length - closedCount} · 显示 ${trades.length} 条`;
    const operationText = operation => `${operation.action}\n${operation.time || '时间待确认'}\n价格 ${number(operation.price)} · 数量 ${number(operation.quantity)}`;
    const activity = row => {
      if (!row.latest_operation) return '最近操作页未覆盖';
      if (row.operation_count === 1 && row.record_kind === 'operation') {
        const values = recordColumns(row);
        // One-way/unknown operations cannot be placed in open/close columns.
        return !values.entry_is_fill && !values.close_is_fill ? operationText(row.latest_operation) : row.latest_operation.action;
      }
      const details = document.createElement('details');
      const summary = document.createElement('summary');
      summary.textContent = `${row.latest_operation.action}\n${row.operation_count > 1 ? '共 ' + row.operation_count + ' 笔操作，点击展开' : '查看成交明细'}`;
      details.append(summary);
      for (const operation of row.operations) {
        const item = document.createElement('p');
        item.textContent = operationText(operation);
        details.append(item);
      }
      return details;
    };
    const annotated = (value, hint) => {
      if (!hint) return value;
      const label = document.createElement('span');
      label.textContent = value || '—';
      const note = document.createElement('small');
      note.className = 'copy-fill-note';
      note.textContent = hint;
      label.append(note);
      return label;
    };
    const columns = row => {
      const values = recordColumns(row);
      const open = row.state === 'open';
      const openingHint = values.entry_is_fill ? '本次开/加仓成交' : row.record_kind === 'estimate' ? '首笔可见开仓' : '';
      return [
        [`${row.symbol} / ${row.direction}`, row.direction === '多' ? 'copy-long' : row.direction === '空' ? 'copy-short' : ''],
        [row.status + (row.partial_closed ? '\n已部分平仓' : ''), 'copy-status-' + row.state],
        [annotated(values.opened_at, openingHint)],
        [number(values.entry_price)],
        [annotated(number(open ? row.remaining_quantity : values.entry_quantity), open && row.remaining_quantity != null && !row.estimated ? '按成交推算' : '')],
        ...(open ? [] : [[annotated(values.closed_at, values.close_is_fill ? '本次平/减仓成交' : '')]]),
        [number(values.close_price)],
        [number(values.closed_quantity)],
        [activity(row), 'copy-activity'],
      ];
    };
    table('holdings-body', holdings, columns, historyUnavailable
      ? '持仓数据暂不可用，等待刷新'
      : symbol ? '当前品种暂无可显示的持仓' : '暂无可显示的持仓');
    table('records-body', trades, columns, historyUnavailable
      ? '公开记录暂不可用，等待刷新'
      : '当前筛选范围暂无交易记录');
    sectionState('orders-state', snapshot.orders, '操作记录');
    sectionState('positions-state', snapshot.positions, '仓位记录');
  }
  async function refresh() {
    if (pending || !active()) return;
    pending = true;
    button.disabled = true;
    const portfolioId = selectedId;
    const sequence = ++requestSequence;
    const controller = new AbortController();
    requestController = controller;
    const timeout = setTimeout(() => controller.abort(), 22000);
    byId('refresh-state').textContent = '正在检查最新记录…';
    try {
      const response = await fetch('./api/copy-trading?portfolio_id=' + encodeURIComponent(portfolioId), {cache: 'no-store', signal: controller.signal});
      if (!response.ok) throw new Error('读取失败');
      const data = await response.json();
      if (sequence !== requestSequence || portfolioId !== selectedId) return;
      if (data.portfolio_id !== portfolioId) throw new Error('带单员身份不匹配');
      if (!data.orders || !data.positions || !Array.isArray(data.orders.rows) || !Array.isArray(data.positions.rows) || !data.profile) throw new Error('数据结构异常');
      for (const name of ['orders', 'positions', 'profile']) {
        if (data[name].status === 'unavailable' && snapshot?.[name]?.status !== 'unavailable' && snapshot?.[name]?.fetched_at) {
          data[name] = {...snapshot[name], status:'stale', error:data[name].error, diagnostic:data[name].diagnostic};
        }
      }
      snapshot = data;
      updateRegistry(data.traders);
      present();
      const healthy = [data.orders, data.positions, data.profile].every(section => section.status === 'ok');
      setStatus(healthy ? '记录已读取 · 每2分钟检查更新，币安可能延迟发布' : '部分数据暂不可用或已过期，请查看各列表的获取时间', !healthy);
    } catch (_) {
      if (sequence !== requestSequence || portfolioId !== selectedId) return;
      setStatus(snapshot ? '刷新失败，正在显示上次记录；以下获取时间未更新' : '暂时无法读取这位带单员的记录，请稍后刷新', true);
      if (!snapshot) {
        byId('position-visibility').textContent = '当前持仓公开状态待核验。';
        for (const section of ['orders', 'positions']) {
          byId(section + '-state').textContent = '尚未取得数据';
        }
        showEmpty('尚未取得数据', '暂时无法读取记录');
      }
    } finally {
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
  filter.addEventListener('change', () => { render(); remember(); });
  statusFilter.addEventListener('change', () => { render(); remember(); });
  traderSelect.addEventListener('change', () => {
    remember();
    requestController?.abort();
    requestSequence += 1;
    pending = false;
    button.disabled = false;
    selectedId = traderSelect.value;
    const saved = traderStates.get(selectedId);
    snapshot = saved?.snapshot || null;
    lastCheckedAt = saved?.lastCheckedAt || 0;
    present(saved?.symbol || '', saved?.state || '');
    setStatus(saved?.message || '等待读取这位带单员的记录', saved?.warning || false);
    activate();
  });
  button.addEventListener('click', refresh);
  window.addEventListener('app-view-change', activate);
  document.addEventListener('visibilitychange', activate);
  window.addEventListener('pagehide', () => clearTimeout(timer));
  present();
  activate();
})();
