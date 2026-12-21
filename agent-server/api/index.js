// Vercel entry: every path is rewritten here (see vercel.json); lib/core.mjs does the routing.
import { handle } from '../lib/core.mjs';

async function readBody(req){
  if(req.method === 'GET' || req.method === 'HEAD') return '';
  const chunks = []; let size = 0;
  for await (const c of req){ size += c.length; if(size > 256 * 1024) break; chunks.push(c); }
  return Buffer.concat(chunks).toString('utf8');
}

export default async function (req, res){
  const headers = {}; for(const [k, v] of Object.entries(req.headers)) headers[k.toLowerCase()] = Array.isArray(v) ? v.join(',') : v;
  const out = await handle({ method: req.method, url: req.url, headers, body: await readBody(req),
    ip: (headers['x-real-ip'] || headers['x-forwarded-for'] || '').split(',')[0].trim() });
  res.statusCode = out.status;
  for(const [k, v] of Object.entries(out.headers || {})) res.setHeader(k, v);
  res.end(out.body);
}

export const config = { api: { bodyParser: false } };
