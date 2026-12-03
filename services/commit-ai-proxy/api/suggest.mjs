import { handleCommitSuggestRequest } from '../proxy-core.mjs';

function readNodeBody(req, maxBytes = 14 * 1024) {
  if (typeof req.body === 'string') return Promise.resolve({ text: req.body, tooLarge: Buffer.byteLength(req.body, 'utf8') > maxBytes });
  if (req.body && typeof req.body === 'object') {
    const text = JSON.stringify(req.body);
    return Promise.resolve({ text, tooLarge: Buffer.byteLength(text, 'utf8') > maxBytes });
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let tooLarge = false;
    req.on('data', chunk => {
      total += chunk.length;
      if (total > maxBytes) {
        tooLarge = true;
      } else {
        chunks.push(chunk);
      }
    });
    req.on('end', () => resolve({ text: tooLarge ? '' : Buffer.concat(chunks).toString('utf8'), tooLarge }));
    req.on('error', reject);
  });
}

export default async function handler(req, res) {
  const url = new URL(req.url || '/suggest', 'http://localhost');
  const method = String(req.method || 'GET').toUpperCase();
  const body = method === 'POST' ? await readNodeBody(req) : { text: '', tooLarge: false };
  if (body.tooLarge) {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.statusCode = 413;
    res.end(JSON.stringify({ ok: false, error: 'Request payload is too large.' }));
    return;
  }
  const forwarded = String(req.headers?.['x-forwarded-for'] || '');
  const clientIp = forwarded.split(',')[0].trim() || req.socket?.remoteAddress || 'unknown';
  const result = await handleCommitSuggestRequest({
    method,
    pathname: url.pathname,
    headers: req.headers,
    bodyText: body.text,
    clientIp,
    env: process.env,
    fetchImpl: globalThis.fetch,
  });
  for (const [k, v] of Object.entries(result.headers)) {
    res.setHeader(k, v);
  }
  res.statusCode = result.status;
  res.end(result.body);
}
