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

const MAX_BODY_BYTES = 14 * 1024;

async function readBoundedText(request, maxBytes = MAX_BODY_BYTES) {
  if (!request.body || typeof request.body.getReader !== 'function') {
    const text = await request.text();
    const bytes = new TextEncoder().encode(text).length;
    return { text: bytes > maxBytes ? '' : text, tooLarge: bytes > maxBytes };
  }
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { text: '', tooLarge: true };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { text: new TextDecoder().decode(merged), tooLarge: false };
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const method = String(request.method || 'GET').toUpperCase();
    const contentLength = Number(request.headers.get('content-length') || '0');
    if (method === 'POST' && Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
      return new Response(JSON.stringify({ ok: false, error: 'Request payload is too large.' }), {
        status: 413,
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' },
      });
    }
    let bodyText = '';
    if (method === 'POST') {
      const read = await readBoundedText(request, MAX_BODY_BYTES);
      if (read.tooLarge) {
        return new Response(JSON.stringify({ ok: false, error: 'Request payload is too large.' }), {
          status: 413,
          headers: { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' },
        });
      }
      bodyText = read.text;
    }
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
