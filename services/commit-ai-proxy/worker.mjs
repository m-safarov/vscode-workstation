import { handleCommitSuggestRequest } from './proxy-core.mjs';

function createEdgeCache(origin, ctx) {
  const edgeCache = globalThis.caches?.default;
  if (!edgeCache) return null;
  const cacheUrl = key => `${origin}/__edge_cache/${encodeURIComponent(key)}`;
  return {
    async get(key) {
      const hit = await edgeCache.match(new Request(cacheUrl(key), { method: 'GET' }));
      if (!hit) return null;
      return hit.json();
    },
    async put(key, payload, ttlSeconds) {
      const req = new Request(cacheUrl(key), { method: 'GET' });
      const res = new Response(JSON.stringify(payload), {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': `public, max-age=${Math.max(30, Number(ttlSeconds) || 300)}`,
        },
      });
      const write = edgeCache.put(req, res);
      if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(write);
      else await write;
    },
  };
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const method = String(request.method || 'GET').toUpperCase();
    const contentLength = Number(request.headers.get('content-length') || '0');
    if (method === 'POST' && Number.isFinite(contentLength) && contentLength > 14 * 1024) {
      return new Response(JSON.stringify({ ok: false, error: 'Request payload is too large.' }), {
        status: 413,
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' },
      });
    }
    const bodyText = method === 'POST' ? await request.text() : '';
    const clientIp = request.headers.get('cf-connecting-ip')
      || (request.headers.get('x-forwarded-for') || '').split(',')[0].trim()
      || 'unknown';
    const result = await handleCommitSuggestRequest({
      method,
      pathname: url.pathname,
      headers: request.headers,
      bodyText,
      clientIp,
      env,
      fetchImpl: globalThis.fetch,
      cache: createEdgeCache(url.origin, ctx),
    });
    return new Response(result.body, {
      status: result.status,
      headers: result.headers,
    });
  },
};
