(() => {
  "use strict";

  const PAGE_LOCATION = window.location;
  const USE_PROXY = PAGE_LOCATION.protocol === "https:" && !["localhost", "127.0.0.1"].includes(PAGE_LOCATION.hostname);
  const DIRECT_API = "https://fapi.binance.com";
  const API_ROOT = USE_PROXY ? new URL("api/binance", PAGE_LOCATION.href).href : DIRECT_API;
  const WS_ROOT = "wss://fstream.binance.com/ws";
  const HOUR = 60 * 60 * 1000;
  const FRAME_CONFIG = Object.freeze({
    h4: { interval: "4h", ms: 4 * HOUR, limit: 1000, label: "H4" },
    h1: { interval: "1h", ms: HOUR, limit: 320, label: "H1" },
    m15: { interval: "15m", ms: 15 * 60 * 1000, limit: 320, label: "M15" }
  });
  const SYMBOLS = Object.freeze({
    XAUUSDT: { label: "黄金", base: "XAU" },
    BTCUSDT: { label: "比特币", base: "BTC" },
    SNDKUSDT: { label: "SanDisk", base: "SNDK" },
    SKHYNIXUSDT: { label: "SK hynix", base: "SKHYNIX" }
  });
  const DATABASE_NAME = "price-action-zone-cache";
  const DATABASE_VERSION = 1;
  const DATABASE_STORE = "ohlc";
  const CACHE_MAX_AGE = 7 * 24 * HOUR;
  const PRICE_FALLBACK_INTERVAL = 15 * 1000;
  const DAY_STATS_REFRESH_INTERVAL = 60 * 1000;
  const FRAME_REFRESH_INTERVAL = 15 * 60 * 1000;
  const MAX_RECONNECT_DELAY = 30 * 1000;
  const SVG_NS = "http://www.w3.org/2000/svg";

  const state = {
    symbol: "XAUUSDT",
    price: NaN,
    priceAt: 0,
    dayStats: null,
    dayStatsAt: 0,
    frames: { h4: [], h1: [], m15: [] },
    zones: [],
    volumeProfile: null,
    chartFrame: "h4",
    visibleBars: 100,
    loadGeneration: 0,
    abortController: null,
    priceSocket: null,
    reconnectTimer: null,
    pricePollTimer: null,
    dayStatsTimer: null,
    frameRefreshTimer: null,
    reconnectAttempt: 0,
    macroActive: false,
    chartMeta: null,
    zoneRoleSignature: ""
  };

  const $ = (id) => document.getElementById(id);
  const priceFormatter = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const zonePriceFormatter = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
  const dateTimeFormatter = new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false
  });

  function clamp(value, minimum, maximum) {
    return Math.min(maximum, Math.max(minimum, value));
  }

  function formatPrice(value) {
    return Number.isFinite(value) ? priceFormatter.format(value) : "—";
  }

  function formatZonePrice(value) {
    return Number.isFinite(value) ? zonePriceFormatter.format(Math.round(value)) : "—";
  }

  function formatZone(zone) {
    return zone ? `${formatZonePrice(zone.low)} – ${formatZonePrice(zone.high)}` : "—";
  }

  function formatProfilePrice(value, binSize = 1) {
    if (!Number.isFinite(value)) return "—";
    const digits = binSize >= 1 ? 0 : binSize >= 0.1 ? 1 : 2;
    return new Intl.NumberFormat("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(value);
  }

  function formatProfileRange(range, binSize) {
    return range ? `${formatProfilePrice(range.low, binSize)} – ${formatProfilePrice(range.high, binSize)}` : "—";
  }

  function formatTime(timestamp) {
    return Number.isFinite(timestamp) ? dateTimeFormatter.format(new Date(timestamp)).replace("24:", "00:") : "—";
  }

  function escapeHtml(value) {
    return String(value)
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#039;");
  }

  function showError(message = "") {
    const banner = $("error-banner");
    banner.textContent = message;
    banner.classList.toggle("visible", Boolean(message));
  }

  function setConnection(connected, text) {
    $("live-state").classList.toggle("connected", connected);
    $("live-text").textContent = text;
  }

  function updatePrice(value, timestamp = Date.now()) {
    if (!Number.isFinite(value) || value <= 0) return;
    state.price = value;
    state.priceAt = timestamp;
    $("current-price").textContent = formatPrice(value);
    $("price-time").textContent = `更新 ${formatTime(timestamp)}`;
    const mapPrice = $("zone-current-price");
    if (mapPrice) mapPrice.textContent = formatPrice(value);
    const mapMeta = $("zone-current-meta");
    if (mapMeta && !state.zones.some((zone) => zoneRole(zone, value) === "active")) {
      mapMeta.textContent = `实时Mark Price · 更新 ${formatTime(timestamp)}`;
    }
    setConnection(true, "实时价格已连接");
    renderMarketAnalysis(value);
    renderVolumeProfile(value);
    window.dispatchEvent(new CustomEvent("market-price", { detail: { symbol: state.symbol, price: value, timestamp } }));
    const nextSignature = displayZoneSignature(value);
    if (nextSignature !== state.zoneRoleSignature) {
      renderZones();
      renderChart();
    }
  }

  function renderDayStats() {
    const stats = state.dayStats;
    const changeElement = $("day-change");
    const change = stats?.changePercent;
    changeElement.classList.remove("positive", "negative");
    if (Number.isFinite(change)) {
      changeElement.textContent = `${change > 0 ? "+" : ""}${change.toFixed(2)}%`;
      if (change !== 0) changeElement.classList.add(change > 0 ? "positive" : "negative");
    } else {
      changeElement.textContent = "—";
    }
    $("day-last-price").textContent = formatPrice(stats?.lastPrice);
    $("day-high").textContent = formatPrice(stats?.high);
    $("day-low").textContent = formatPrice(stats?.low);
  }

  function openDatabase() {
    if (!("indexedDB" in window)) return Promise.resolve(null);
    return new Promise((resolve) => {
      const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
      request.onupgradeneeded = () => {
        const database = request.result;
        if (!database.objectStoreNames.contains(DATABASE_STORE)) {
          database.createObjectStore(DATABASE_STORE, { keyPath: "key" });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
      request.onblocked = () => resolve(null);
    });
  }

  async function readFrameCache(symbol, frameKey) {
    const database = await openDatabase();
    if (!database) return [];
    return new Promise((resolve) => {
      const transaction = database.transaction(DATABASE_STORE, "readonly");
      const request = transaction.objectStore(DATABASE_STORE).get(`${symbol}:${frameKey}`);
      request.onsuccess = () => {
        const record = request.result;
        const valid = record && Date.now() - record.savedAt <= CACHE_MAX_AGE && Array.isArray(record.candles);
        resolve(valid ? record.candles.slice(-FRAME_CONFIG[frameKey].limit) : []);
      };
      request.onerror = () => resolve([]);
      transaction.oncomplete = () => database.close();
    });
  }

  async function writeFrameCache(symbol, frameKey, candles) {
    const database = await openDatabase();
    if (!database) return;
    const compact = candles.slice(-FRAME_CONFIG[frameKey].limit);
    const transaction = database.transaction(DATABASE_STORE, "readwrite");
    transaction.objectStore(DATABASE_STORE).put({ key: `${symbol}:${frameKey}`, savedAt: Date.now(), candles: compact });
    transaction.oncomplete = () => database.close();
    transaction.onerror = () => database.close();
  }

  async function fetchJson(path, signal) {
    const candidates = [`${API_ROOT}${path}`];
    if (USE_PROXY) candidates.push(`${DIRECT_API}${path}`);
    let lastError = null;
    for (const url of candidates) {
      try {
        const response = await fetch(url, { signal, headers: { Accept: "application/json" }, cache: "no-store" });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return await response.json();
      } catch (error) {
        if (error.name === "AbortError") throw error;
        lastError = error;
      }
    }
    throw lastError || new Error("行情请求失败");
  }

  function compactKline(item) {
    if (!Array.isArray(item) || item.length < 7) return null;
    const candle = {
      t: Number(item[0]),
      o: Number(item[1]),
      h: Number(item[2]),
      l: Number(item[3]),
      c: Number(item[4]),
      v: Number(item[5]),
      ct: Number(item[6])
    };
    return Object.values(candle).every(Number.isFinite) ? candle : null;
  }

  function mergeCandles(existing, incoming, limit) {
    const byTime = new Map();
    for (const candle of [...existing, ...incoming]) byTime.set(candle.t, candle);
    return [...byTime.values()].sort((a, b) => a.t - b.t).slice(-limit);
  }

  async function requestFrame(frameKey, incremental, signal) {
    const config = FRAME_CONFIG[frameKey];
    const limit = incremental ? 4 : config.limit;
    const path = `/fapi/v1/klines?symbol=${encodeURIComponent(state.symbol)}&interval=${config.interval}&limit=${limit}`;
    const payload = await fetchJson(path, signal);
    if (!Array.isArray(payload)) throw new Error(`${config.label} K线格式无效`);
    const now = Date.now();
    return payload.map(compactKline).filter((candle) => candle && candle.ct < now);
  }

  async function loadFrames({ incremental = false, quiet = false } = {}) {
    const generation = state.loadGeneration;
    const symbol = state.symbol;
    const signal = state.abortController?.signal;
    if (!quiet) $("zone-state").textContent = "正在读取H4/H1收盘K线";

    if (!incremental) {
      const [cachedH4, cachedH1, cachedM15] = await Promise.all([
        readFrameCache(symbol, "h4"),
        readFrameCache(symbol, "h1"),
        readFrameCache(symbol, "m15")
      ]);
      if (generation !== state.loadGeneration || symbol !== state.symbol) return;
      state.frames.h4 = cachedH4;
      state.frames.h1 = cachedH1;
      state.frames.m15 = cachedM15;
      if (cachedH4.length || cachedH1.length) recalculateZones();
    }

    const results = await Promise.allSettled([
      requestFrame("h4", incremental, signal),
      requestFrame("h1", incremental, signal),
      requestFrame("m15", incremental, signal)
    ]);
    if (generation !== state.loadGeneration || symbol !== state.symbol) return;

    const failures = [];
    for (const [index, frameKey] of ["h4", "h1", "m15"].entries()) {
      const result = results[index];
      if (result.status === "fulfilled" && result.value.length) {
        state.frames[frameKey] = mergeCandles(state.frames[frameKey], result.value, FRAME_CONFIG[frameKey].limit);
        writeFrameCache(symbol, frameKey, state.frames[frameKey]);
      } else if (!state.frames[frameKey].length) {
        failures.push(FRAME_CONFIG[frameKey].label);
      }
    }

    recalculateZones();
    if (failures.length) {
      showError(`${failures.join("/")} 历史价格暂时不可用；页面会保留本地缓存并自动重试。`);
    } else {
      showError("");
    }
  }

  async function requestPriceOnce() {
    const generation = state.loadGeneration;
    const symbol = state.symbol;
    try {
      const payload = await fetchJson(`/fapi/v1/ticker/price?symbol=${encodeURIComponent(symbol)}`, state.abortController?.signal);
      if (generation !== state.loadGeneration || symbol !== state.symbol) return;
      updatePrice(Number(payload.price), Date.now());
    } catch (error) {
      if (error.name !== "AbortError" && !Number.isFinite(state.price)) setConnection(false, "实时价格重连中");
    }
  }

  async function requestDayStats() {
    const generation = state.loadGeneration;
    const symbol = state.symbol;
    try {
      const payload = await fetchJson(`/fapi/v1/ticker/24hr?symbol=${encodeURIComponent(symbol)}`, state.abortController?.signal);
      if (generation !== state.loadGeneration || symbol !== state.symbol) return;
      const nextStats = {
        changePercent: Number(payload.priceChangePercent),
        high: Number(payload.highPrice),
        low: Number(payload.lowPrice),
        lastPrice: Number(payload.lastPrice),
        bid: Number(payload.bidPrice),
        ask: Number(payload.askPrice)
      };
      state.dayStats = Object.values(nextStats).every(Number.isFinite) ? nextStats : null;
      state.dayStatsAt = state.dayStats ? Date.now() : 0;
      renderDayStats();
    } catch (error) {
      if (error.name !== "AbortError" && !state.dayStats) renderDayStats();
    }
  }

  function scheduleReconnect() {
    clearTimeout(state.reconnectTimer);
    const delay = Math.min(MAX_RECONNECT_DELAY, 1000 * 2 ** Math.min(5, state.reconnectAttempt++));
    state.reconnectTimer = setTimeout(connectPriceSocket, delay);
  }

  function connectPriceSocket() {
    if (state.priceSocket) {
      state.priceSocket.onclose = null;
      state.priceSocket.close();
    }
    const generation = state.loadGeneration;
    const symbol = state.symbol.toLowerCase();
    const socket = new WebSocket(`${WS_ROOT}/${symbol}@markPrice@1s`);
    state.priceSocket = socket;
    socket.onopen = () => {
      if (generation !== state.loadGeneration) return socket.close();
      state.reconnectAttempt = 0;
      setConnection(true, "实时价格已连接");
    };
    socket.onmessage = (event) => {
      if (generation !== state.loadGeneration) return;
      try {
        const payload = JSON.parse(event.data);
        updatePrice(Number(payload.p), Number(payload.E) || Date.now());
      } catch (_) {}
    };
    socket.onerror = () => socket.close();
    socket.onclose = () => {
      if (generation !== state.loadGeneration) return;
      setConnection(false, "实时价格重连中");
      scheduleReconnect();
    };
  }

  function buildZones() {
    const fallbackPrice = state.frames.h1.at(-1)?.c || state.frames.h4.at(-1)?.c;
    const referencePrice = Number.isFinite(state.price) ? state.price : fallbackPrice;
    return window.PriceActionZones?.buildZones(state.frames, referencePrice) || [];
  }

  function zoneRole(zone, price) {
    return window.PriceActionZones?.zoneRole(zone, price) || "unknown";
  }

  function zoneQuality(zone) {
    if (zone.resistanceKind === "support-flip") return "历史支撑转压力 · 尚待回测";
    if (zone.resistanceKind === "box-upper") return "箱体上沿多次受阻";
    if (zone.doubleBottom && zone.frames.includes("h4")) return "双底强支撑";
    if (zone.highTouches > zone.lowTouches && zoneRole(zone, state.price) !== "resistance") return "历史压力转支撑";
    if (zone.confluence && zone.touches >= 3) return "H4/H1共振承接";
    if (zone.frames.includes("h4") && zone.touches >= 3) return "H4重复承接";
    if (zone.confluence) return "H4/H1重合";
    return "重复触碰";
  }

  function displayZoneSignature(referencePrice) {
    const selection = window.PriceActionZones?.selectForDisplay(state.zones, referencePrice)
      || { active: null, supports: [], resistances: [] };
    return [
      selection.active?.center,
      ...selection.resistances.map((zone) => zone.center),
      ...selection.supports.map((zone) => zone.center)
    ].filter(Number.isFinite).join("|");
  }

  function renderMarketAnalysis(referencePrice = state.price) {
    const currentPrice = Number(referencePrice);
    const currentElement = $("analysis-current-price");
    if (!currentElement) return;
    const badge = $("market-analysis-badge");
    const summary = $("market-analysis-summary");
    const resistanceElement = $("analysis-nearest-resistance");
    const supportElement = $("analysis-nearest-support");
    const positionElement = $("analysis-range-position");
    const positionLabel = $("analysis-position-label");
    const marker = $("analysis-position-marker");
    const observation = $("analysis-observation");
    currentElement.textContent = formatPrice(currentPrice);

    if (!Number.isFinite(currentPrice) || !state.zones.length) {
      badge.textContent = "等待区域";
      summary.textContent = "正在根据当前价格与最近支撑、压力计算区间位置。";
      resistanceElement.textContent = "—";
      supportElement.textContent = "—";
      positionElement.textContent = "—";
      positionLabel.textContent = "等待计算";
      marker.style.left = "50%";
      observation.textContent = "区域完成计算后显示观察重点。";
      return;
    }

    const selection = window.PriceActionZones?.selectForDisplay(state.zones, currentPrice)
      || { active: null, supports: [], resistances: [] };
    const nearestResistance = selection.resistances[0];
    const nearestSupport = selection.active || selection.supports[0];
    const active = selection.active;

    resistanceElement.textContent = formatZone(nearestResistance);
    supportElement.textContent = formatZone(nearestSupport);
    if (active) {
      const activePosition = clamp((currentPrice - active.low) / Math.max(active.high - active.low, .01) * 100, 0, 100);
      badge.textContent = "关键区内";
      summary.textContent = `价格正在 ${formatZone(active)} 区域内运行，关注是否出现有效离开。`;
      positionElement.textContent = `区域内 ${Math.round(activePosition)}%`;
      positionLabel.textContent = "关键区内";
      marker.style.left = `${activePosition}%`;
      observation.textContent = `观察：价格能否有效离开 ${formatZone(active)}；仅短暂刺穿不视为区域失效。`;
      return;
    }

    if (nearestSupport && nearestResistance && nearestResistance.low > nearestSupport.high) {
      const position = clamp((currentPrice - nearestSupport.high) / (nearestResistance.low - nearestSupport.high) * 100, 0, 100);
      const location = position >= 72 ? "区间上部" : position <= 28 ? "区间下部" : "区间中部";
      badge.textContent = position >= 72 ? "临近压力" : position <= 28 ? "临近支撑" : "区间运行";
      summary.textContent = position >= 72
        ? "价格位于区间上部，正在接近上方压力。"
        : position <= 28 ? "价格位于区间下部，正在接近下方支撑。" : "价格位于最近支撑与压力之间，暂处区间中部。";
      positionElement.textContent = `${location} ${Math.round(position)}%`;
      positionLabel.textContent = `${Math.round(position)}%`;
      marker.style.left = `${position}%`;
      observation.textContent = position >= 72
        ? `观察：能否突破 ${formatZonePrice(nearestResistance.high)} 并回踩确认；若受阻，关注 ${formatZonePrice(nearestSupport.high)} 附近反应。`
        : position <= 28
          ? `观察：能否守住 ${formatZonePrice(nearestSupport.low)} 并重新回到区间；若失守，等待下一支撑区域。`
          : `观察：上方 ${formatZone(nearestResistance)}，下方 ${formatZone(nearestSupport)}；等待价格靠近边界。`;
      return;
    }

    const fallbackZone = nearestResistance || nearestSupport;
    badge.textContent = nearestResistance ? "上方参考压力" : "暂无近端压力";
    summary.textContent = nearestResistance
      ? "当前没有确认的近端压力；上方仅保留历史结构参考区。"
      : "当前未识别到明确近端压力，页面不会用普通摆动高点强行补位。";
    positionElement.textContent = "单侧区域";
    positionLabel.textContent = "等待双侧";
    marker.style.left = nearestResistance ? "78%" : "22%";
    observation.textContent = fallbackZone
      ? `观察：最近有效支撑为 ${formatZone(nearestSupport || fallbackZone)}；参考压力需等待价格回测后确认。`
      : "观察：等待H4/H1形成新的重复承接或支阻互换区域。";
  }

  function renderVolumeProfile(referencePrice = state.price) {
    const pocElement = $("volume-profile-poc");
    if (!pocElement) return;
    const valueAreaElement = $("volume-profile-value-area");
    const nearestBandElement = $("volume-profile-nearest-band");
    const barsElement = $("volume-profile-bars");
    const statusElement = $("volume-profile-status");
    const profile = state.volumeProfile;
    if (!profile) {
      pocElement.textContent = "—";
      valueAreaElement.textContent = "—";
      nearestBandElement.textContent = "—";
      barsElement.innerHTML = "";
      const volumeCandles = state.frames.m15.filter((candle) => Number.isFinite(candle.v) && candle.v > 0).length;
      statusElement.textContent = volumeCandles
        ? `有效样本仅${volumeCandles}根，需要至少40根已收盘15分钟K线。`
        : "正在等待含成交量的15分钟K线。";
      return;
    }

    const nearestBand = window.LowLoadVolumeProfile.selectNearestDenseBand(profile, Number(referencePrice));
    pocElement.textContent = formatProfilePrice(profile.poc, profile.binSize);
    valueAreaElement.textContent = formatProfileRange(profile.valueArea, profile.binSize);
    nearestBandElement.textContent = formatProfileRange(nearestBand, profile.binSize);
    barsElement.innerHTML = profile.displayBins.map((bin) => `<div class="volume-profile-row${bin.poc ? " poc" : ""}">
      <span>${escapeHtml(formatProfilePrice(bin.center, profile.binSize))}</span>
      <i style="width:${Math.max(3, Math.round(bin.ratio * 100))}%"></i>
    </div>`).join("");
    statusElement.textContent = `基于${profile.candlesUsed}根已收盘M15 K线 · 70%价值区 · ${formatTime(state.frames.m15.at(-1)?.ct)}`;
  }

  function recalculateZones() {
    state.zones = buildZones();
    state.volumeProfile = window.LowLoadVolumeProfile?.buildVolumeProfile(state.frames.m15, {
      maxCandles: FRAME_CONFIG.m15.limit,
      binCount: 48,
      valueAreaRatio: 0.7
    }) || null;
    $("bar-counts").textContent = `H4 ${state.frames.h4.length} · H1 ${state.frames.h1.length}`;
    const enough = state.frames.h4.length >= 60 && state.frames.h1.length >= 60;
    const referencePrice = Number.isFinite(state.price) ? state.price : state.frames.h1.at(-1)?.c;
    const selection = window.PriceActionZones?.selectForDisplay(state.zones, referencePrice)
      || { active: null, supports: [], resistances: [] };
    const visibleCount = selection.supports.length + selection.resistances.length + (selection.active ? 1 : 0);
    $("zone-state").textContent = enough ? `已筛选 ${visibleCount} 个主要区域` : "历史样本不足，等待补充";
    $("zone-updated").textContent = formatTime(Date.now());
    renderZones();
    renderVolumeProfile(Number.isFinite(state.price) ? state.price : state.frames.m15.at(-1)?.c);
    renderChart();
  }

  function zoneBandMarkup(zone, role) {
    const frames = zone.frames.map((frame) => FRAME_CONFIG[frame].label).join("/");
    const frameLabel = zone.confluence ? "H4/H1共振" : zone.frames.includes("h4") ? "H4" : "H1";
    let title;
    if (role === "resistance") {
      title = zone.resistanceKind === "support-flip" ? "历史支阻互换参考压力" : "箱体上沿压力区";
    } else if (zone.doubleBottom && zone.frames.includes("h4")) {
      title = "H4双底强支撑区";
    } else if (zone.highTouches > zone.lowTouches) {
      title = `${frameLabel}压力转支撑区`;
    } else {
      title = `${frameLabel}下方支撑区`;
    }
    return `<div class="zone-band ${role}">
      <div class="zone-band-copy">
        <strong>${escapeHtml(title)}</strong>
        <small>${escapeHtml(zoneQuality(zone))} · ${zone.touches}次摆动触碰 · ${escapeHtml(frames)}</small>
      </div>
      <b class="zone-band-price">${escapeHtml(formatZone(zone))}</b>
    </div>`;
  }

  function renderZones() {
    const referencePrice = Number.isFinite(state.price) ? state.price : state.frames.h1.at(-1)?.c || state.frames.h4.at(-1)?.c;
    const selection = window.PriceActionZones?.selectForDisplay(state.zones, referencePrice)
      || { active: null, supports: [], resistances: [] };
    const { supports, resistances, active } = selection;

    const upperBands = [...resistances].sort((a, b) => b.center - a.center).map((zone) => zoneBandMarkup(zone, "resistance"));
    const lowerBands = [...supports].sort((a, b) => b.center - a.center).map((zone) => zoneBandMarkup(zone, "support"));
    const currentMeta = active
      ? `当前位于 ${formatZone(active)} · ${zoneQuality(active)}`
      : `实时Mark Price · 更新 ${formatTime(state.priceAt || Date.now())}`;
    const currentBand = `<div class="zone-band current">
      <div class="zone-band-copy"><strong>当前价</strong><small id="zone-current-meta">${escapeHtml(currentMeta)}</small></div>
      <b id="zone-current-price" class="zone-band-price">${escapeHtml(formatPrice(referencePrice))}</b>
    </div>`;
    $("zone-map-list").innerHTML = [...upperBands, currentBand, ...lowerBands].join("");
    state.zoneRoleSignature = displayZoneSignature(referencePrice);
    renderMarketAnalysis(referencePrice);
  }

  function svgElement(name, attributes = {}) {
    const element = document.createElementNS(SVG_NS, name);
    for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, String(value));
    return element;
  }

  function renderChart() {
    const svg = $("price-chart");
    const allCandles = state.frames[state.chartFrame];
    if (!allCandles.length) {
      svg.innerHTML = '<text x="600" y="240" text-anchor="middle" fill="#8ca0b2" font-size="14">等待历史价格</text>';
      state.chartMeta = null;
      return;
    }

    const count = clamp(state.visibleBars, 30, allCandles.length);
    const candles = allCandles.slice(-count);
    const width = 1200;
    const height = 480;
    const plot = { left: 18, right: 88, top: 16, bottom: 38 };
    const plotWidth = width - plot.left - plot.right;
    const plotHeight = height - plot.top - plot.bottom;
    let minimum = Math.min(...candles.map((candle) => candle.l));
    let maximum = Math.max(...candles.map((candle) => candle.h));
    const padding = Math.max((maximum - minimum) * .08, maximum * .0005);
    minimum -= padding;
    maximum += padding;
    const span = Math.max(maximum - minimum, 1e-9);
    const y = (price) => plot.top + (maximum - price) / span * plotHeight;
    const step = plotWidth / candles.length;
    const bodyWidth = clamp(step * .62, 1.4, 10);

    svg.replaceChildren();
    for (let index = 0; index <= 5; index += 1) {
      const lineY = plot.top + plotHeight * index / 5;
      const price = maximum - span * index / 5;
      svg.append(svgElement("line", { x1: plot.left, x2: width - plot.right, y1: lineY, y2: lineY, stroke: "rgba(170,195,216,.10)", "stroke-width": 1 }));
      const label = svgElement("text", { x: width - plot.right + 10, y: lineY + 4, fill: "#8ca0b2", "font-size": 11 });
      label.textContent = formatPrice(price);
      svg.append(label);
    }

    candles.forEach((candle, index) => {
      const x = plot.left + step * (index + .5);
      const up = candle.c >= candle.o;
      const color = up ? "#ff6672" : "#2fd6a2";
      svg.append(svgElement("line", { x1: x, x2: x, y1: y(candle.h), y2: y(candle.l), stroke: color, "stroke-width": 1.2 }));
      const bodyTop = y(Math.max(candle.o, candle.c));
      const bodyBottom = y(Math.min(candle.o, candle.c));
      svg.append(svgElement("rect", {
        x: x - bodyWidth / 2,
        y: bodyTop,
        width: bodyWidth,
        height: Math.max(1.5, bodyBottom - bodyTop),
        fill: color,
        stroke: color,
        "stroke-width": .8
      }));
    });

    const labelEvery = Math.max(1, Math.floor(candles.length / 5));
    for (let index = 0; index < candles.length; index += labelEvery) {
      const label = svgElement("text", {
        x: plot.left + step * (index + .5), y: height - 13, fill: "#8ca0b2", "font-size": 10, "text-anchor": "middle"
      });
      label.textContent = formatTime(candles[index].t);
      svg.append(label);
    }

    state.chartMeta = { candles, plot, width, height, step, y };
    $("chart-title").textContent = `${FRAME_CONFIG[state.chartFrame].label} K线`;
    $("chart-note").textContent = `${candles.length}根已收盘K线 · ${formatTime(candles[0].t)} 至 ${formatTime(candles.at(-1).t)}`;
  }

  function handleChartPointer(event) {
    const meta = state.chartMeta;
    if (!meta) return;
    const bounds = $("price-chart").getBoundingClientRect();
    const localX = (event.clientX - bounds.left) / bounds.width * meta.width;
    const index = clamp(Math.floor((localX - meta.plot.left) / meta.step), 0, meta.candles.length - 1);
    const candle = meta.candles[index];
    const tooltip = $("chart-tooltip");
    tooltip.innerHTML = `<b>${escapeHtml(formatTime(candle.t))} · ${escapeHtml(FRAME_CONFIG[state.chartFrame].label)}</b>
      <div class="tooltip-grid"><span>开</span><b>${escapeHtml(formatPrice(candle.o))}</b><span>高</span><b>${escapeHtml(formatPrice(candle.h))}</b><span>低</span><b>${escapeHtml(formatPrice(candle.l))}</b><span>收</span><b>${escapeHtml(formatPrice(candle.c))}</b></div>`;
    const wrap = $("chart-wrap").getBoundingClientRect();
    const x = event.clientX - wrap.left;
    const y = event.clientY - wrap.top;
    tooltip.style.left = `${clamp(x + 18, 8, wrap.width - 190)}px`;
    tooltip.style.top = `${clamp(y + 18, 8, wrap.height - 145)}px`;
    tooltip.classList.add("visible");
  }

  function bindEvents() {
    document.querySelectorAll(".symbol-button").forEach((button) => {
      button.addEventListener("click", () => switchSymbol(button.dataset.symbol));
    });
    document.querySelectorAll(".frame-button").forEach((button) => {
      button.addEventListener("click", () => {
        state.chartFrame = button.dataset.frame;
        document.querySelectorAll(".frame-button").forEach((candidate) => candidate.classList.toggle("active", candidate === button));
        renderChart();
      });
    });
    $("price-chart").addEventListener("pointermove", handleChartPointer);
    $("price-chart").addEventListener("pointerleave", () => $("chart-tooltip").classList.remove("visible"));
    $("chart-wrap").addEventListener("wheel", (event) => {
      event.preventDefault();
      const total = state.frames[state.chartFrame].length;
      if (!total) return;
      const direction = event.deltaY > 0 ? 1 : -1;
      state.visibleBars = clamp(Math.round(state.visibleBars * (1 + direction * .12)), 30, total);
      renderChart();
    }, { passive: false });
    window.addEventListener("resize", renderChart, { passive: true });
    window.addEventListener("paper-positions-changed", renderChart);
    window.addEventListener("beforeunload", cleanup);
  }

  function cleanup() {
    state.abortController?.abort();
    clearTimeout(state.reconnectTimer);
    clearInterval(state.pricePollTimer);
    clearInterval(state.dayStatsTimer);
    clearInterval(state.frameRefreshTimer);
    if (state.priceSocket) {
      state.priceSocket.onclose = null;
      state.priceSocket.close();
    }
    window.macroMonitor?.stop();
  }

  function currentQuoteSnapshot() {
    return {
      symbol: state.symbol,
      price: state.price,
      timestamp: state.priceAt,
      changePercent: state.dayStats?.changePercent,
      high: state.dayStats?.high,
      low: state.dayStats?.low,
      bid: state.dayStats?.bid,
      ask: state.dayStats?.ask
    };
  }

  async function getLatestQuote(symbol, { force = false, includeStats = true } = {}) {
    if (!SYMBOLS[symbol]) throw new Error("不支持的交易标的");
    const currentSnapshotIsFresh = symbol === state.symbol && Number.isFinite(state.price) && Date.now() - state.priceAt < 5_000;
    const currentStatsAreFresh = symbol === state.symbol && state.dayStats && Date.now() - state.dayStatsAt < DAY_STATS_REFRESH_INTERVAL;
    if (!force && currentSnapshotIsFresh && (!includeStats || currentStatsAreFresh)) return currentQuoteSnapshot();

    const priceRequest = fetchJson(`/fapi/v1/ticker/price?symbol=${encodeURIComponent(symbol)}`);
    const statsRequest = includeStats
      ? fetchJson(`/fapi/v1/ticker/24hr?symbol=${encodeURIComponent(symbol)}`)
      : Promise.resolve(null);
    const [pricePayload, statsPayload] = await Promise.all([priceRequest, statsRequest]);
    const quote = {
      symbol,
      price: Number(pricePayload?.price),
      timestamp: Date.now(),
      changePercent: Number(statsPayload?.priceChangePercent),
      high: Number(statsPayload?.highPrice),
      low: Number(statsPayload?.lowPrice),
      bid: Number(statsPayload?.bidPrice),
      ask: Number(statsPayload?.askPrice)
    };
    if (!Number.isFinite(quote.price) || quote.price <= 0) throw new Error("最新价格格式无效");
    return quote;
  }

  async function switchSymbol(symbol) {
    const macro = window.macroMonitor?.supports(symbol) || false;
    if (!macro && !SYMBOLS[symbol]) return;
    state.loadGeneration += 1;
    state.abortController?.abort();
    state.abortController = new AbortController();
    clearTimeout(state.reconnectTimer);
    if (state.priceSocket) {
      state.priceSocket.onclose = null;
      state.priceSocket.close();
      state.priceSocket = null;
    }
    state.macroActive = macro;
    document.querySelectorAll(".symbol-button").forEach((button) => button.classList.toggle("active", button.dataset.symbol === symbol));
    $("contract-monitor").hidden = macro;
    $("macro-monitor").hidden = !macro;
    showError("");
    if (macro) {
      $("brand-subtitle").textContent = `${symbol} · 市场报价与日度参考走势`;
      window.macroMonitor.select(symbol);
      return;
    }
    window.macroMonitor?.stop();
    state.symbol = symbol;
    state.price = NaN;
    state.priceAt = 0;
    state.dayStats = null;
    state.dayStatsAt = 0;
    state.frames = { h4: [], h1: [], m15: [] };
    state.zones = [];
    state.volumeProfile = null;
    state.zoneRoleSignature = "";
    state.visibleBars = 100;
    state.reconnectAttempt = 0;
    window.dispatchEvent(new CustomEvent("market-symbol", { detail: { symbol } }));
    $("brand-subtitle").textContent = `${symbol} · 实时价格与H4/H1固定区域`;
    $("market-symbol").textContent = `BINANCE FUTURES · ${symbol}`;
    $("current-price").textContent = "—";
    $("price-time").textContent = "等待报价";
    renderDayStats();
    $("zone-state").textContent = "正在读取H4/H1收盘K线";
    $("bar-counts").textContent = "H4 0 · H1 0";
    $("zone-updated").textContent = "—";
    showError("");
    renderZones();
    renderVolumeProfile();
    renderChart();
    setConnection(false, "正在连接实时价格");
    requestPriceOnce();
    requestDayStats();
    connectPriceSocket();
    await loadFrames();
  }

  async function start() {
    bindEvents();
    state.abortController = new AbortController();
    await switchSymbol(state.symbol);
    state.pricePollTimer = setInterval(() => {
      if (!state.macroActive && (!state.priceSocket || state.priceSocket.readyState !== WebSocket.OPEN || Date.now() - state.priceAt > 10_000)) {
        requestPriceOnce();
      }
    }, PRICE_FALLBACK_INTERVAL);
    state.dayStatsTimer = setInterval(() => { if (!state.macroActive) requestDayStats(); }, DAY_STATS_REFRESH_INTERVAL);
    state.frameRefreshTimer = setInterval(() => { if (!state.macroActive) loadFrames({ incremental: true, quiet: true }); }, FRAME_REFRESH_INTERVAL);
  }

  window.marketMonitor = {
    getSnapshot() { return currentQuoteSnapshot(); },
    getLatestQuote,
    switchSymbol
  };

  start().catch((error) => {
    showError(`页面初始化失败：${error.message || "未知错误"}`);
    setConnection(false, "行情连接失败");
  });
})();
