import { createServer } from 'node:http';
import worker, { isPublicDataPath } from '../../src/worker.js';

const port = Number(process.env.PORT || 8941);
const origin = `http://127.0.0.1:${port}`;
const relay = 'http://127.0.0.1:8937/minimaomao-data/lead-portfolio/';
const memory = new Map();
const maxCacheEntries = 64;
const maxCacheBytes = 512 * 1024;

// The same bounded market and lead-record cache policy also works off Cloudflare.
globalThis.caches = { default: {
  async match(request) {
    const item = memory.get(request.url);
    if (item?.expires > Date.now()) return new Response(item.body, { headers: item.headers });
    memory.delete(request.url);
    return undefined;
  },
  async put(request, response) {
    const seconds = Number(response.headers.get('Cache-Control')?.match(/max-age=(\d+)/)?.[1]);
    if (!seconds || !response.body) return;
    const reader = response.body.getReader();
    const chunks = [];
    let bytes = 0;
    try {
      for (;;) {
        const {done, value} = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > maxCacheBytes) { await reader.cancel(); return; }
        chunks.push(value);
      }
    } finally { reader.releaseLock(); }
    memory.delete(request.url);
    if (memory.size >= maxCacheEntries) memory.delete(memory.keys().next().value);
    memory.set(request.url, { body: Buffer.concat(chunks, bytes), headers: response.headers, expires: Date.now() + seconds * 1000 });
  }
}};

let active = 0;
const maxActive = 16;
const respond = (response, status, message) => response.writeHead(status, {'Content-Type':'text/plain; charset=UTF-8','Cache-Control':'no-store'}).end(message);
const server = createServer({requestTimeout:10000,headersTimeout:5000,keepAliveTimeout:5000}, async (request, response) => {
  if (request.method !== 'GET') return respond(response, 405, '仅支持只读查询');
  if (!request.url?.startsWith('/api/') || request.url.length > 1024) return respond(response, 404, '接口不存在');
  const url = new URL(origin + request.url);
  if (!isPublicDataPath(url.pathname)) return respond(response, 404, '接口不存在');
  if (active >= maxActive) return respond(response, 503, '请求较多，请稍后再试');

  active += 1;
  const pending = [];
  try {
    const result = await worker.fetch(new Request(url), {COPY_TRADING_RELAY_PREFIX:relay,MACRO_LOCAL:true,MARK_PRICES_LOCAL:true}, {waitUntil:task=>pending.push(task)});
    // Binance responses are already decoded by fetch, so send the decoded length.
    const headers = new Headers(result.headers);
    for (const key of ['content-encoding','content-length','transfer-encoding','set-cookie','www-authenticate']) headers.delete(key);
    const body = Buffer.from(await result.arrayBuffer());
    response.writeHead(result.status, Object.fromEntries(headers)).end(body);
  } catch (error) {
    console.error('Public data request failed:', error.name);
    if (!response.headersSent) respond(response, 503, '数据暂时无法获取');
    else response.end();
  } finally {
    await Promise.allSettled(pending);
    active -= 1;
  }
});
server.maxConnections = 48;
server.listen(port, '127.0.0.1');

// Linux reports peak resident memory in KiB. systemd also applies a hard cgroup limit.
setInterval(() => {
  if (process.resourceUsage().maxRSS >= 900 * 1024) process.exit(1);
}, 1000).unref();
