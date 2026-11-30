(() => {
  const instruments = new Map([
    ['DXY',{name:'美元指数',unit:'点',digits:2}],
    ['US10Y',{name:'美国 10 年期国债收益率',unit:'%',digits:3}]
  ]);
  const $ = id => document.getElementById(`macro-${id}`);
  const time = new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
  const historyCache = new Map();
  let selected = null, controller = null, points = [];
  const number = value => Number.isFinite(value) ? value.toFixed(instruments.get(selected).digits) : '—';
  const signed = (value,digits) => `${value>0?'+':''}${value.toFixed(digits)}`;

  function link(id,data) {
    $(id).textContent = data.source;
    $(id).href = data.sourceUrl;
  }

  function renderQuote(data) {
    for (const [id,value] of Object.entries({value:data.value,previous:data.previous,high:data.high,low:data.low})) $(id).textContent = number(value);
    $('time').textContent = `${data.stale?'上次成功报价':'报价'} ${time.format(new Date(data.timestamp))} 北京时间`;
    link('quote-source',data);
    const change = Number.isFinite(data.previous) ? data.value-data.previous : null;
    const element = $('change');
    element.classList.toggle('positive',change>0);
    element.classList.toggle('negative',change<0);
    if (change == null) element.textContent='—';
    else if (selected==='US10Y') element.textContent=`${signed(change*100,1)} bp`;
    else element.textContent=data.previous>0 ? `${signed(change/data.previous*100,2)}%` : '—';
  }

  function draw() {
    const chart = $('chart');
    chart.replaceChildren();
    if (!points.length) return;
    const width = chart.clientWidth, height = chart.clientHeight;
    if (!width || !height) return;
    chart.setAttribute('viewBox',`0 0 ${width} ${height}`);
    const bounds = {left:8,right:width-56,top:16,bottom:height-30};
    if (bounds.right<=bounds.left) return;
    const values = points.map(point=>point.value);
    const minimum = Math.min(...values), maximum = Math.max(...values);
    const padding = Math.max((maximum-minimum)*0.1,0.01);
    const low = minimum-padding, high = maximum+padding;
    const x = index => bounds.left+index*(bounds.right-bounds.left)/Math.max(1,points.length-1);
    const y = value => bounds.bottom-(value-low)*(bounds.bottom-bounds.top)/(high-low);
    function add(name,attributes,label) {
      const node = document.createElementNS('http://www.w3.org/2000/svg',name);
      for (const [key,value] of Object.entries(attributes)) node.setAttribute(key,value);
      if (label != null) node.textContent=label;
      chart.append(node);
      return node;
    }
    for (let i=0;i<5;i+=1) {
      const value = low+i*(high-low)/4, lineY = y(value);
      add('line',{x1:bounds.left,x2:bounds.right,y1:lineY,y2:lineY,stroke:'#253744'});
      add('text',{x:bounds.right+6,y:lineY+4,fill:'#8ca0b2','font-size':11},number(value));
    }
    add('polyline',{points:points.map((p,i)=>`${x(i)},${y(p.value)}`).join(' '),fill:'none',stroke:'#eab951','stroke-width':2,'stroke-linejoin':'round'});
    for (const index of new Set([0,Math.floor((points.length-1)/2),points.length-1])) {
      const anchor = index===0?'start':index===points.length-1?'end':'middle';
      add('text',{x:x(index),y:height-7,fill:'#8ca0b2','font-size':11,'text-anchor':anchor},points[index].date.slice(5));
    }
    const end = points.at(-1);
    add('circle',{cx:x(points.length-1),cy:y(end.value),r:3,fill:'#eab951'});
  }

  function renderHistory(data) {
    points = data.points;
    $('history-note').textContent = selected==='DXY' ? '按欧洲央行日度参考汇率估算，与上方市场报价的采样时间不同。' : '美国财政部日度收益率，与上方盘中报价口径不同。';
    link('history-source',data);
    const end = points.at(-1);
    $('range').textContent = `${data.stale?'上次成功数据 · ':''}${points[0].date} ～ ${end.date} · 最新 ${number(end.value)}${instruments.get(selected).unit}`;
    draw();
  }

  async function load(kind,symbol,signal) {
    const url = new URL(`api/macro/${kind}`,document.baseURI);
    url.searchParams.set('symbol',symbol);
    const response = await fetch(url,{signal,cache:'no-store'});
    if (!response.ok) throw new Error('行情暂不可用');
    const data = await response.json();
    if (data.symbol!==symbol) throw new Error('标的响应不匹配');
    return data;
  }

  function refresh() {
    if (!selected || controller || document.hidden || !document.body.classList.contains('monitor-active')) return;
    const symbol = selected;
    const active = new AbortController();
    controller = active;
    const stillCurrent = () => controller===active;
    const quote = load('quote',symbol,active.signal).then(data=>{if(stillCurrent()) renderQuote(data);}).catch(()=>{
      if (stillCurrent()) $('time').textContent = $('value').textContent === '—' ? '报价暂不可用' : $('time').textContent.replace(/^报价/,'上次成功报价') + ($('time').textContent.includes('更新失败')?'':' · 更新失败');
    });
    const saved = historyCache.get(symbol);
    const history = saved?.expires>Date.now() ? Promise.resolve() : load('history',symbol,active.signal).then(data=>{
      if (!stillCurrent()) return;
      historyCache.set(symbol,{data,expires:Date.now()+(data.stale?60000:1800000)});
      renderHistory(data);
    }).catch(()=>{
      if (stillCurrent()) $('history-note').textContent = points.length ? '日度数据更新失败，保留上次结果。' : '日度数据暂不可用。';
    });
    Promise.allSettled([quote,history]).then(()=>{if(stillCurrent()) controller=null;});
  }

  function stop() {
    controller?.abort();
    controller = null;
    selected = null;
  }

  function select(symbol) {
    stop();
    selected = symbol;
    const {name,unit} = instruments.get(symbol);
    $('symbol').textContent = `${name} · ${symbol}`;
    $('unit').textContent = unit;
    for (const id of ['value','change','previous','high','low']) $(id).textContent = '—';
    $('change').classList.remove('positive','negative');
    $('time').textContent = '正在读取报价';
    for (const id of ['quote-source','history-source']) { $(id).removeAttribute('href'); $(id).textContent=''; }
    $('history-note').textContent = '正在读取日度数据';
    $('range').textContent = '';
    points = [];
    draw();
    const saved = historyCache.get(symbol);
    if (saved) renderHistory(saved.data);
    refresh();
  }

  window.macroMonitor = {supports:symbol=>instruments.has(symbol),select,stop};
  window.addEventListener('app-view-change',event=>{if(event.detail?.view==='monitor' && selected) {draw();refresh();}});
  window.addEventListener('resize',()=>{if(selected) draw();});
  document.addEventListener('visibilitychange',refresh);
  window.setInterval(refresh,60000);
})();
