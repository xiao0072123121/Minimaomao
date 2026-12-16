(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.MarketStructure = api;
})(globalThis, function () {
  "use strict";

  function atr14(bars) {
    let total = 0;
    return bars.map(({ h, l }, i) => {
      const previous = bars[i - 1]?.c ?? l;
      const range = Math.max(h, previous) - Math.min(l, previous);
      total = i < 14 ? total + range : total * 13 / 14 + range;
      return i < 13 ? NaN : total / 14;
    });
  }

  // The swing is drawn at its wick, but is unavailable until the second right bar closes.
  function pivotAt(bars, i) {
    const { h, l } = bars[i];
    const adjacent = [bars[i - 2], bars[i - 1], bars[i + 1], bars[i + 2]];
    const high = adjacent.every(bar => h > bar.h);
    const low = adjacent.every(bar => l < bar.l);
    if (high === low) return null; // No intrabar ordering for an outside bar.
    return { index: i, confirmed: i + 2, side: high ? 1 : -1, price: high ? h : l };
  }

  function addSwing(swings, point, minimum) {
    const last = swings.at(-1);
    if (last?.side === point.side) {
      if ((point.price - last.price) * point.side <= 0) return;
      swings.pop();
    } else if (last && (point.price - last.price) * point.side < minimum) {
      return;
    }
    const previous = swings.at(-2);
    const label = !previous || previous.price === point.price ? (point.side === 1 ? "H" : "L")
      : (point.price > previous.price ? "H" : "L") + (point.side === 1 ? "H" : "L");
    swings.push({ ...point, label });
  }

  function layer(bars, atr, pivots, factor) {
    const swings = [], events = [];
    let direction = 0, protection = null, transition = null;
    let lastBreak = -1;
    for (let i = 15; i < bars.length; i++) {
      const point = pivots[i];
      if (point) addSwing(swings, point, atr[point.index] * factor);
      const buffer = atr[i - 1] * 0.1;
      const crossed = level => (bars[i].c - level.price) * level.side > buffer;

      if (protection && crossed(protection)) {
        transition = { index: i, side: -direction };
        events.push({ ...transition, type: "CHoCH", level: protection });
        direction = 0;
        protection = null;
        lastBreak = i;
        continue;
      }

      // A close through a swing must follow a confirmed opposing pivot.
      // Require a higher low (lower high) for the first BOS. Only ratchet
      // protection on subsequent BOS, never on the pivot alone.
      const anchor = swings.at(-1), level = swings.at(-2), previous = swings.at(-3);
      if (!previous || level.index < lastBreak || !crossed(level)) continue;
      const side = level.side;
      if (direction && side !== direction) continue;
      if (!direction && (anchor.price - previous.price) * side <= 0) continue;
      if (!protection || (anchor.price - protection.price) * side > 0) protection = anchor;
      direction = side;
      transition = null;
      lastBreak = i;
      events.push({ index: i, type: "BOS", side, level, protection });
    }
    return { swings, events, direction, protection, transition };
  }

  function inRange(external, bars, atr) {
    const changes = external.events.filter(e => e.type === "CHoCH" && e.index >= bars.length - 20).slice(-3);
    if (changes.length === 3 && changes[0].side !== changes[1].side && changes[1].side !== changes[2].side) return true;
    const recent = external.swings.slice(-6);
    if (recent.length < 6) return false;
    const highs = recent.filter(p => p.side === 1).map(p => p.price);
    const lows = recent.filter(p => p.side === -1).map(p => p.price);
    const compact = prices => Math.max(...prices) - Math.min(...prices) <= atr.at(-1);
    const extending = (values, sign) => values.slice(1).every((v, i) => sign * (v - values[i]) > 0);
    return compact(highs) && compact(lows) && ![1, -1].some(s => extending(highs, s) && extending(lows, s))
      && bars.at(-1).c <= Math.max(...highs) && bars.at(-1).c >= Math.min(...lows);
  }

  function analyze(bars) {
    const atr = atr14(bars);
    const pivots = bars.map((_, i) => i >= 15 ? pivotAt(bars, i - 2) : null);
    const external = layer(bars, atr, pivots, 1.5);
    const internal = layer(bars, atr, pivots, 0.75);
    let status = "等待结构确认";
    if (inRange(external, bars, atr)) status = "区间震荡";
    else if (external.transition) status = "趋势过渡";
    else if (external.direction === 1) status = internal.direction === -1 ? "多头回调" : "多头趋势";
    else if (external.direction === -1) status = internal.direction === 1 ? "空头反弹" : "空头趋势";
    return { external, internal, status };
  }

  return { analyze };
});
