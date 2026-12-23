// TODOPOP agent server: OAuth 2.1 (+ dynamic client registration), a remote MCP server
// (streamable HTTP) and a REST API, all in front of the agent_* functions in Supabase.
// No secrets live here: the Supabase key is the public one the app ships with, and every
// function in the database checks a device secret or an agent token itself.
import { createHash } from 'node:crypto';
import { authorizePage } from './pages.mjs';

export const SUPA_URL = process.env.SUPABASE_URL || 'https://whdgffkvdojytcmkheig.supabase.co';
export const SUPA_KEY = process.env.SUPABASE_ANON_KEY || 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6IndoZGdmZmt2ZG9qeXRjbWtoZWlnIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTI4NTgwNzEsImV4cCI6MjEwODQzNDA3MX0.peQAySPOR51McONE2Un3jh0CkPoRCvApIMkTdvVA80M';
const DOCS = 'https://todopop.app/agents';
const SCOPES = ['bubbles:add', 'bubbles:read', 'bubbles:complete'];
const MCP_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

export class RpcError extends Error { constructor(code, status){ super(code); this.code = code; this.status = status; } }

// PostgREST: POST /rest/v1/rpc/<fn> with named arguments
export async function supabaseRpc(fn, args = {}){
  const r = await fetch(`${SUPA_URL}/rest/v1/rpc/${fn}`, {
    method: 'POST', body: JSON.stringify(args),
    headers: { apikey: SUPA_KEY, Authorization: `Bearer ${SUPA_KEY}`, 'Content-Type': 'application/json' } });
  const text = await r.text(); let data = null; try{ data = text ? JSON.parse(text) : null; }catch(e){}
  if(!r.ok) throw new RpcError(data?.message && /^[a-z_]+$/.test(data.message) ? data.message : 'server_error', r.status);
  return data;
}

const ERR_STATUS = { unauthorized:401, forbidden:403, not_found:404, rate_limited:429, too_many_pending:429, too_many:429, bad_request:400 };
const ERR_TEXT = {
  unauthorized: 'This token isn’t valid any more. Connect again from TODOPOP.',
  forbidden: 'This connection isn’t allowed to do that. You can change what it may do in TODOPOP: third O → Connect an agent.',
  not_found: 'No bubble with that id.',
  rate_limited: 'Too many requests. Wait a minute and try again.',
  too_many_pending: 'TODOPOP has 200 bubbles waiting to be picked up. Open the app so it can catch up, then try again.',
  too_many: 'This device already has 20 agents connected. Remove one in TODOPOP first.',
  bad_request: 'Each bubble needs a title (up to 48 characters); a batch holds 1 to 50 bubbles.',
  server_error: 'Something went wrong on the TODOPOP server. Try again in a moment.',
};
const errStatus = c => ERR_STATUS[c] || 500;

const json = (status, body, headers = {}) => ({ status, headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Authorization, Content-Type, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS', 'Access-Control-Expose-Headers': 'WWW-Authenticate, Mcp-Session-Id' };
const NOSTORE = { 'Cache-Control': 'no-store', Pragma: 'no-cache' };
const b64u = buf => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const s256 = v => b64u(createHash('sha256').update(v).digest());
const bearer = h => (/^Bearer\s+(\S+)$/i.exec(h || '') || [])[1] || '';

function itemFrom(a){
  if(!a || typeof a !== 'object') return {};
  const o = { title: a.title };
  if(a.note != null) o.note = String(a.note);
  if(a.due != null) o.due = String(a.due);
  if(a.urgency != null) o.urgency = String(a.urgency);
  return o;
}

// ---------- MCP ----------
const TOOLS = [
  { name: 'create_bubble', scope: 'add', title: 'Add a bubble',
    description: 'Add one task to the user’s TODOPOP list as a floating bubble. It appears on their computer within a few seconds while TODOPOP is open, or the next time it opens.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['title'], properties: {
      title: { type: 'string', maxLength: 48, description: 'Short task name, as the user would write it. Up to 48 characters.' },
      note: { type: 'string', maxLength: 300, description: 'Optional. A URL becomes the bubble’s link; other text becomes its first step.' },
      due: { type: 'string', description: 'Optional deadline, ISO 8601. A date alone (2026-12-23) means the end of that day in the user’s time zone.' },
      urgency: { type: 'string', enum: ['remind', 'soon', 'today', 'now'], description: 'Optional. How big the bubble starts: remind (small) to now (biggest). Default soon.' } } },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } },
  { name: 'create_bubbles', scope: 'add', title: 'Add several bubbles',
    description: 'Add several tasks at once (1 to 50), for example a study plan or the action items from a meeting.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['items'], properties: {
      items: { type: 'array', minItems: 1, maxItems: 50, items: { type: 'object', additionalProperties: false, required: ['title'], properties: {
        title: { type: 'string', maxLength: 48 }, note: { type: 'string', maxLength: 300 }, due: { type: 'string' },
        urgency: { type: 'string', enum: ['remind', 'soon', 'today', 'now'] } } } } } },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } },
  { name: 'list_bubbles', scope: 'read', title: 'List bubbles',
    description: 'List the user’s open bubbles: the ones in TODOPOP and the ones waiting to be picked up. Each has an id for complete_bubble.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    annotations: { readOnlyHint: true, openWorldHint: false } },
  { name: 'complete_bubble', scope: 'complete', title: 'Pop a bubble',
    description: 'Mark a bubble as done. TODOPOP pops it the next time it checks in.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['id'], properties: {
      id: { type: 'string', description: 'The bubble’s id, from list_bubbles or create_bubble.' } } },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } },
];

const describe = b => `“${b.title}”` + (b.due ? ` (due ${b.due})` : '') + (b.status === 'pending' ? ', waiting for the app' : b.status === 'completing' ? ', being popped' : '') + ` [id ${b.id}]`;

async function callTool(rpc, token, name, args){
  if(name === 'create_bubble' || name === 'create_bubbles'){
    const items = name === 'create_bubble' ? [itemFrom(args)] : (Array.isArray(args?.items) ? args.items.map(itemFrom) : []);
    const r = await rpc('agent_call', { p_token: token, p_op: 'create', p_args: { items } });
    const n = r.bubbles.length;
    return { text: `Added ${n} bubble${n === 1 ? '' : 's'} to TODOPOP:\n` + r.bubbles.map(b => '• ' + describe(b)).join('\n') + '\nThey appear on the user’s computer within a few seconds while TODOPOP is open.', data: r };
  }
  if(name === 'list_bubbles'){
    const r = await rpc('agent_call', { p_token: token, p_op: 'list', p_args: {} });
    const text = r.bubbles.length ? `${r.bubbles.length} open bubble${r.bubbles.length === 1 ? '' : 's'}:\n` + r.bubbles.map(b => '• ' + describe(b)).join('\n') : 'No open bubbles.';
    return { text, data: r };
  }
  if(name === 'complete_bubble'){
    const r = await rpc('agent_call', { p_token: token, p_op: 'complete', p_args: { id: String(args?.id || '') } });
    return { text: `Done: ${describe(r.bubble)}.`, data: r };
  }
  throw Object.assign(new Error('unknown tool'), { rpcCode: -32602 });
}

async function mcpOne(rpc, token, msg){
  const { id, method, params } = msg || {};
  const isNote = id === undefined || id === null;
  const ok = result => isNote ? null : { jsonrpc: '2.0', id, result };
  const fail = (code, message) => isNote ? null : { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
  if(!msg || msg.jsonrpc !== '2.0' || typeof method !== 'string'){
    if(msg && (msg.result !== undefined || msg.error !== undefined)) return null; // a client's reply: nothing to say
    return fail(-32600, 'Invalid request');
  }
  if(method.startsWith('notifications/')) return null;
  if(method === 'initialize'){
    const want = params?.protocolVersion;
    return ok({ protocolVersion: MCP_VERSIONS.includes(want) ? want : MCP_VERSIONS[1],
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'todopop', title: 'TODOPOP', version: '1.0.0', websiteUrl: DOCS },
      instructions: 'TODOPOP shows the user’s tasks as floating bubbles on their desktop. Use create_bubble or create_bubbles to add tasks (short titles, up to 48 characters; put links or details in note). Use list_bubbles to see what is open, and complete_bubble to pop one when it is done.' });
  }
  if(method === 'ping') return ok({});
  if(method === 'tools/list'){
    const me = await rpc('agent_call', { p_token: token, p_op: 'whoami', p_args: {} });
    return ok({ tools: TOOLS.filter(t => me.scopes.includes(t.scope)).map(({ scope, ...t }) => t) });
  }
  if(method === 'tools/call'){
    const tool = TOOLS.find(t => t.name === params?.name);
    if(!tool) return fail(-32602, `Unknown tool: ${params?.name}`);
    try{
      const r = await callTool(rpc, token, tool.name, params?.arguments || {});
      return ok({ content: [{ type: 'text', text: r.text }], structuredContent: r.data, isError: false });
    }catch(e){
      if(e instanceof RpcError && e.code === 'unauthorized') throw e;   // lets the client refresh its token
      const code = e instanceof RpcError ? e.code : 'server_error';
      return ok({ content: [{ type: 'text', text: ERR_TEXT[code] || ERR_TEXT.server_error }], isError: true });
    }
  }
  if(method === 'resources/list') return ok({ resources: [] });
  if(method === 'prompts/list') return ok({ prompts: [] });
  return fail(-32601, `Method not found: ${method}`);
}

// ---------- the router ----------
// req: { method, url, headers (lower-case), body (string | object | undefined), ip }
export async function handle(req, rpc = supabaseRpc){
  const u = new URL(req.url, 'http://x'), path = u.pathname.replace(/\/+$/, '') || '/';
  const h = req.headers || {};
  const proto = (h['x-forwarded-proto'] || 'https').split(',')[0], host = h['x-forwarded-host'] || h.host || 'localhost';
  const BASE = process.env.PUBLIC_URL || `${proto}://${host}`;
  const M = req.method.toUpperCase();
  const challenge = { 'WWW-Authenticate': `Bearer resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp"` };
  const parse = () => {
    if(req.body && typeof req.body === 'object') return req.body;
    const s = String(req.body || ''); const ct = h['content-type'] || '';
    if(/json/.test(ct) || /^\s*[{[]/.test(s)){ try{ return JSON.parse(s || '{}'); }catch(e){ return undefined; } }
    return Object.fromEntries(new URLSearchParams(s));
  };

  if(M === 'OPTIONS') return { status: 204, headers: CORS, body: '' };

  if(path === '/') return { status: 302, headers: { Location: DOCS }, body: '' };
  if(path === '/health') return json(200, { ok: true });

  // --- OAuth discovery ---
  if(path === '/.well-known/oauth-protected-resource' || path === '/.well-known/oauth-protected-resource/mcp')
    return json(200, { resource: `${BASE}/mcp`, authorization_servers: [BASE], scopes_supported: SCOPES, bearer_methods_supported: ['header'],
      resource_name: 'TODOPOP', resource_documentation: DOCS }, CORS);
  if(path === '/.well-known/oauth-authorization-server' || path === '/.well-known/oauth-authorization-server/mcp')
    return json(200, { issuer: BASE, authorization_endpoint: `${BASE}/authorize`, token_endpoint: `${BASE}/token`, registration_endpoint: `${BASE}/register`,
      response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'], code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'], scopes_supported: SCOPES, service_documentation: DOCS }, CORS);

  // --- dynamic client registration (RFC 7591) ---
  if(path === '/register' && M === 'POST'){
    const b = parse() || {};
    const uris = Array.isArray(b.redirect_uris) ? b.redirect_uris.map(String) : [];
    try{
      const c = await rpc('agent_client_register', { p_name: String(b.client_name || ''), p_redirect_uris: uris });
      return json(201, { client_id: c.client_id, client_id_issued_at: Math.floor(Date.now() / 1000), client_name: c.client_name, redirect_uris: c.redirect_uris,
        grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none', scope: SCOPES.join(' ') }, { ...CORS, ...NOSTORE });
    }catch(e){
      const code = e.code === 'invalid_redirect_uri' ? 'invalid_redirect_uri' : e.code === 'rate_limited' ? 'temporarily_unavailable' : 'invalid_client_metadata';
      return json(e.code === 'rate_limited' ? 429 : 400, { error: code, error_description: code === 'invalid_redirect_uri' ? 'redirect_uris must be https, a localhost http address or an app scheme' : 'could not register' }, CORS);
    }
  }

  // --- authorize: the page that asks for the 6-digit code ---
  if(path === '/authorize' && (M === 'GET' || M === 'POST')){
    const p = M === 'GET' ? Object.fromEntries(u.searchParams) : (parse() || {});
    const client = p.client_id ? await rpc('agent_client_get', { p_client: String(p.client_id) }).catch(() => null) : null;
    if(!client) return { status: 400, headers: { 'Content-Type': 'text/html; charset=utf-8', ...NOSTORE }, body: authorizePage({ fatal: 'This connection link is missing its app details. Start connecting again from your agent.' }) };
    if(!client.redirect_uris.includes(p.redirect_uri)) return { status: 400, headers: { 'Content-Type': 'text/html; charset=utf-8', ...NOSTORE }, body: authorizePage({ fatal: 'This connection link points somewhere it isn’t allowed to. Start connecting again from your agent.' }) };
    const back = (q) => { const r = new URL(p.redirect_uri); for(const [k, v] of Object.entries(q)) if(v != null) r.searchParams.set(k, v); return { status: 302, headers: { Location: r.toString(), ...NOSTORE }, body: '' }; };
    if(p.response_type !== 'code') return back({ error: 'unsupported_response_type', state: p.state, iss: BASE });
    if(p.code_challenge_method !== 'S256' || !/^[A-Za-z0-9_-]{43,128}$/.test(p.code_challenge || '')) return back({ error: 'invalid_request', error_description: 'PKCE with S256 is required', state: p.state, iss: BASE });
    const scopes = String(p.scope || '').split(/\s+/).filter(Boolean).map(s => s.replace(/^bubbles:/, ''));
    const keep = { client_id: p.client_id, redirect_uri: p.redirect_uri, state: p.state || '', code_challenge: p.code_challenge, code_challenge_method: 'S256', response_type: 'code', scope: p.scope || '', resource: p.resource || '' };
    const page = (status, extra) => ({ status, headers: { 'Content-Type': 'text/html; charset=utf-8', ...NOSTORE, 'X-Frame-Options': 'DENY', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; font-src https://todopop.app; img-src 'self' data:; frame-ancestors 'none'" },
      body: authorizePage({ client, keep, redirectHost: (() => { try{ const r = new URL(p.redirect_uri); return /^https?:$/.test(r.protocol) ? r.host : ''; }catch(e){ return ''; } })(), ...extra }) });
    if(M === 'GET') return page(200, {});
    if(p.deny) return back({ error: 'access_denied', state: p.state, iss: BASE });
    const digits = String(p.pair_code || '').replace(/\D/g, '');
    if(digits.length !== 6) return page(400, { error: 'Type the 6 digits shown in TODOPOP.' });
    try{
      const r = await rpc('agent_authorize', { p_client: p.client_id, p_redirect: p.redirect_uri, p_challenge: p.code_challenge, p_scopes: scopes, p_code: digits, p_ip: req.ip || h['x-forwarded-for']?.split(',')[0]?.trim() || '' });
      if(r.error === 'bad_code') return page(400, { error: 'That code didn’t work. Check it in TODOPOP (codes last 10 minutes), or make a new one.' });
      return back({ code: r.code, state: p.state, iss: BASE });
    }catch(e){
      if(e.code === 'rate_limited') return page(429, { error: 'Too many tries. Wait 10 minutes, then make a new code in TODOPOP.' });
      return page(500, { error: 'Something went wrong. Try again in a moment.' });
    }
  }

  // --- token ---
  if(path === '/token' && M === 'POST'){
    const b = parse() || {};
    const basic = /^Basic\s+(\S+)$/i.exec(h.authorization || '');   // clients that send client_id as HTTP Basic
    if(basic && !b.client_id){ try{ b.client_id = decodeURIComponent(Buffer.from(basic[1], 'base64').toString().split(':')[0]); }catch(e){} }
    const bad = (error, status = 400) => json(status, { error }, { ...CORS, ...NOSTORE });
    try{
      if(b.grant_type === 'authorization_code'){
        if(!b.code || !b.code_verifier || !/^[A-Za-z0-9._~-]{43,128}$/.test(b.code_verifier)) return bad('invalid_request');
        const t = await rpc('agent_token_exchange', { p_code: String(b.code), p_client: String(b.client_id || ''), p_redirect: String(b.redirect_uri || ''), p_challenge: s256(b.code_verifier) });
        return json(200, t, { ...CORS, ...NOSTORE });
      }
      if(b.grant_type === 'refresh_token'){
        if(!b.refresh_token) return bad('invalid_request');
        const t = await rpc('agent_token_refresh', { p_refresh: String(b.refresh_token), p_client: String(b.client_id || '') });
        return json(200, t, { ...CORS, ...NOSTORE });
      }
      return bad('unsupported_grant_type');
    }catch(e){
      return e.code === 'invalid_grant' ? bad('invalid_grant') : e.code === 'too_many' ? bad('access_denied') : bad('server_error', 500);
    }
  }

  // --- MCP (streamable HTTP, JSON responses, no sessions) ---
  if(path === '/mcp'){
    if(M !== 'POST') return json(405, { error: 'This MCP server only answers POST requests.' }, { ...CORS, Allow: 'POST, OPTIONS' });
    const token = bearer(h.authorization);
    if(!token) return json(401, { error: 'unauthorized', error_description: 'Connect from your agent: it will ask for the code shown in TODOPOP.' }, { ...CORS, ...challenge });
    const body = parse();
    if(body === undefined) return json(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, CORS);
    const batch = Array.isArray(body), msgs = batch ? body : [body];
    try{
      // a plain request that needs no token check still proves the token, so a dead one triggers re-auth at once
      if(msgs.some(m => m?.method === 'initialize')) await rpc('agent_call', { p_token: token, p_op: 'whoami', p_args: {} });
      const out = (await Promise.all(msgs.map(m => mcpOne(rpc, token, m)))).filter(Boolean);
      if(!out.length) return { status: 202, headers: CORS, body: '' };
      return json(200, batch ? out : out[0], CORS);
    }catch(e){
      if(e instanceof RpcError && e.code === 'unauthorized') return json(401, { error: 'invalid_token' }, { ...CORS, 'WWW-Authenticate': challenge['WWW-Authenticate'] + ', error="invalid_token"' });
      if(e instanceof RpcError && e.code === 'rate_limited') return json(429, { error: 'rate_limited' }, CORS);
      return json(500, { jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Internal error' } }, CORS);
    }
  }

  // --- REST ---
  const rest = /^(?:\/v1)?\/bubbles(?:\/(batch)|\/([^/]+)\/(complete))?$/.exec(path);
  if(rest){
    const token = bearer(h.authorization);
    const err = code => json(errStatus(code), { error: code, message: ERR_TEXT[code] || ERR_TEXT.server_error }, code === 'unauthorized' ? { ...CORS, 'WWW-Authenticate': 'Bearer' } : CORS);
    if(!token) return err('unauthorized');
    try{
      if(!rest[1] && !rest[2] && M === 'GET') return json(200, await rpc('agent_call', { p_token: token, p_op: 'list', p_args: {} }), CORS);
      if(M !== 'POST') return json(405, { error: 'method_not_allowed' }, CORS);
      if(rest[2]) return json(200, await rpc('agent_call', { p_token: token, p_op: 'complete', p_args: { id: decodeURIComponent(rest[2]) } }), CORS);
      const b = parse();
      if(b === undefined) return err('bad_request');
      if(rest[1]){
        const items = Array.isArray(b) ? b : Array.isArray(b?.items) ? b.items : null;
        if(!items) return err('bad_request');
        return json(201, await rpc('agent_call', { p_token: token, p_op: 'create', p_args: { items: items.map(itemFrom) } }), CORS);
      }
      const r = await rpc('agent_call', { p_token: token, p_op: 'create', p_args: { items: [itemFrom(b)] } });
      return json(201, { bubble: r.bubbles[0] }, CORS);
    }catch(e){ return err(e instanceof RpcError ? e.code : 'server_error'); }
  }

  return json(404, { error: 'not_found', docs: DOCS }, CORS);
}
