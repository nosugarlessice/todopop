-- TODOPOP: "Connect an agent"
-- Run this once in Supabase (SQL Editor → New query → paste → Run). Running it again is safe.
--
-- What it stores, and nothing else:
--   * a random device ID and a hash of its secret (no email, no password, no name)
--   * connected agents: their name, what they may do, and hashes of their tokens
--   * bubbles an agent proposed that the app hasn't picked up yet, and (only while an agent
--     with "read" access is connected) the titles and deadlines of your open bubbles
-- Unpairing the device deletes every row that belongs to it.
--
-- The tables are closed to the public key: every read and write goes through the functions
-- below, and each one checks a device secret or an agent token first.

create table if not exists agent_devices (
  id uuid primary key default gen_random_uuid(),
  secret_hash text not null,
  created_at timestamptz not null default now(),
  seen_at timestamptz not null default now()
);

create table if not exists agent_codes (            -- 6-digit pairing codes, 10 minutes
  code text primary key,
  device_id uuid not null references agent_devices on delete cascade,
  scopes text[] not null,
  expires_at timestamptz not null
);

create table if not exists agent_clients (          -- OAuth dynamic client registration
  id text primary key,
  name text not null,
  redirect_uris text[] not null,
  created_at timestamptz not null default now(),
  used_at timestamptz
);

create table if not exists agent_tokens (           -- one row per connected agent
  id uuid primary key default gen_random_uuid(),
  device_id uuid not null references agent_devices on delete cascade,
  kind text not null check (kind in ('oauth', 'key')),
  name text not null,
  client_id text,
  scopes text[] not null,
  access_hash text unique,
  access_exp timestamptz,                           -- null for API keys
  refresh_hash text unique,
  created_at timestamptz not null default now(),
  used_at timestamptz,
  win_start timestamptz not null default now(),
  win_count int not null default 0
);

create table if not exists agent_grants (           -- OAuth authorization codes, 5 minutes
  code_hash text primary key,
  client_id text not null,
  redirect_uri text not null,
  challenge text not null,
  device_id uuid not null references agent_devices on delete cascade,
  scopes text[] not null,
  expires_at timestamptz not null
);

create table if not exists agent_bubbles (
  id uuid primary key default gen_random_uuid(),
  device_id uuid not null references agent_devices on delete cascade,
  app_id text,                                      -- the bubble's id inside the app, once it's there
  title text not null,
  note text,
  due text,
  urgency text,
  status text not null check (status in ('pending', 'open', 'closing', 'done')),
  agent_id uuid references agent_tokens on delete set null,
  from_agent boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  done_at timestamptz,
  unique (device_id, app_id)
);
create index if not exists agent_bubbles_dev on agent_bubbles (device_id, status);

create table if not exists agent_misses (           -- wrong pairing codes, for rate limiting
  ip text not null,
  at timestamptz not null default now()
);
create index if not exists agent_misses_at on agent_misses (at);

alter table agent_devices enable row level security;
alter table agent_codes   enable row level security;
alter table agent_clients enable row level security;
alter table agent_tokens  enable row level security;
alter table agent_grants  enable row level security;
alter table agent_bubbles enable row level security;
alter table agent_misses  enable row level security;
revoke all on agent_devices, agent_codes, agent_clients, agent_tokens, agent_grants, agent_bubbles, agent_misses from anon, authenticated;

-- ---------- helpers (not callable from outside) ----------
create or replace function agent_h(t text) returns text language sql immutable
as $$ select encode(sha256(convert_to(t, 'UTF8')), 'hex') $$;

create or replace function agent_rand() returns text language sql volatile
as $$ select replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '') $$;

create or replace function agent_err(code text) returns void language plpgsql
as $$ begin raise exception '%', code using errcode = 'P0001'; end $$;

create or replace function agent_scopes(s text[]) returns text[] language sql immutable
as $$ select coalesce(array_agg(distinct x order by x), '{}') from unnest(coalesce(s, '{}')) x where x in ('add', 'read', 'complete') $$;

create or replace function agent_dev(p_device uuid, p_secret text) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare d uuid;
begin
  update agent_devices set seen_at = now() where id = p_device and secret_hash = agent_h(coalesce(p_secret, '')) returning id into d;
  if d is null then perform agent_err('unauthorized'); end if;
  return d;
end $$;

create or replace function agent_agents(p_device uuid) returns json
language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(json_agg(json_build_object('id', id, 'name', name, 'kind', kind, 'scopes', scopes,
    'created_at', created_at, 'used_at', used_at) order by created_at), '[]')
  from agent_tokens where device_id = p_device
$$;

create or replace function agent_bubble_json(b agent_bubbles, p_agent_name text) returns json language sql stable as $$
  select json_build_object('id', b.id, 'title', b.title, 'note', b.note, 'due', b.due, 'urgency', b.urgency,
    'status', case b.status when 'closing' then 'completing' else b.status end,
    'added_by', case when b.from_agent then coalesce(p_agent_name, 'an agent') else 'you' end,
    'created_at', b.created_at)
$$;

-- ---------- called by the app (device secret) ----------
create or replace function agent_device_new() returns json
language plpgsql security definer set search_path = public, pg_temp as $$
declare s text := agent_rand(); d uuid;
begin
  delete from agent_devices v where v.seen_at < now() - interval '30 days'
    and not exists (select 1 from agent_tokens t where t.device_id = v.id);
  insert into agent_devices (secret_hash) values (agent_h(s)) returning id into d;
  return json_build_object('device_id', d, 'secret', s);
end $$;

create or replace function agent_pair_code(p_device uuid, p_secret text, p_scopes text[]) returns json
language plpgsql security definer set search_path = public, pg_temp as $$
declare d uuid := agent_dev(p_device, p_secret); sc text[] := agent_scopes(p_scopes); c text; e timestamptz := now() + interval '10 minutes';
begin
  if cardinality(sc) = 0 then perform agent_err('bad_request'); end if;
  delete from agent_codes where device_id = d or expires_at < now();
  loop
    c := lpad((('x' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 8))::bit(32)::bigint % 1000000)::text, 6, '0');
    begin
      insert into agent_codes (code, device_id, scopes, expires_at) values (c, d, sc, e);
      exit;
    exception when unique_violation then null;
    end;
  end loop;
  return json_build_object('code', c, 'expires_at', e, 'scopes', sc);
end $$;

create or replace function agent_pair_cancel(p_device uuid, p_secret text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare d uuid := agent_dev(p_device, p_secret);
begin delete from agent_codes where device_id = d; end $$;

create or replace function agent_key_new(p_device uuid, p_secret text, p_name text, p_scopes text[]) returns json
language plpgsql security definer set search_path = public, pg_temp as $$
declare d uuid := agent_dev(p_device, p_secret); sc text[] := agent_scopes(p_scopes); k text := 'tp_' || agent_rand(); a uuid;
  n text := left(regexp_replace(trim(coalesce(p_name, '')), '\s+', ' ', 'g'), 40);
begin
  if cardinality(sc) = 0 then perform agent_err('bad_request'); end if;
  if n = '' then n := 'API key'; end if;
  if (select count(*) from agent_tokens where device_id = d) >= 20 then perform agent_err('too_many'); end if;
  insert into agent_tokens (device_id, kind, name, scopes, access_hash) values (d, 'key', n, sc, agent_h(k)) returning id into a;
  return json_build_object('agent_id', a, 'key', k, 'name', n, 'scopes', sc);
end $$;

create or replace function agent_revoke(p_device uuid, p_secret text, p_agent uuid) returns json
language plpgsql security definer set search_path = public, pg_temp as $$
declare d uuid := agent_dev(p_device, p_secret);
begin
  delete from agent_bubbles where device_id = d and agent_id = p_agent and status = 'pending';
  delete from agent_tokens where device_id = d and id = p_agent;
  if not exists (select 1 from agent_tokens where device_id = d and 'read' = any(scopes)) then
    delete from agent_bubbles where device_id = d and not from_agent;   -- nobody may read the list any more
  end if;
  return agent_agents(d);
end $$;

create or replace function agent_unpair(p_device uuid, p_secret text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare d uuid := agent_dev(p_device, p_secret);
begin delete from agent_devices where id = d; end $$;

-- the app checks in every few seconds while an agent is connected:
--   p_taken  [{id, app_id}]  bubbles it picked up
--   p_popped [app_id]        bubbles popped in the app since last time
--   p_open   [{app_id, title, due, urgency}] or null: the whole open list, only when "mirror" was true
create or replace function agent_sync(p_device uuid, p_secret text, p_taken jsonb default '[]', p_popped jsonb default '[]', p_open jsonb default null) returns json
language plpgsql security definer set search_path = public, pg_temp as $$
declare d uuid := agent_dev(p_device, p_secret); mirror boolean; r jsonb;
begin
  for r in select * from jsonb_array_elements(coalesce(p_taken, '[]')) limit 200 loop
    delete from agent_bubbles where device_id = d and app_id = r->>'app_id' and id <> (r->>'id')::uuid;
    update agent_bubbles set status = 'open', app_id = r->>'app_id', updated_at = now()
      where device_id = d and id = (r->>'id')::uuid and status = 'pending';
  end loop;
  update agent_bubbles set status = 'done', done_at = now(), updated_at = now()
    where device_id = d and status in ('open', 'closing') and app_id in (select jsonb_array_elements_text(coalesce(p_popped, '[]')));

  mirror := exists (select 1 from agent_tokens where device_id = d and 'read' = any(scopes));
  if mirror and p_open is not null and jsonb_typeof(p_open) = 'array' then
    -- gone from the app without being popped: deleted there
    delete from agent_bubbles where device_id = d and status in ('open', 'closing')
      and app_id not in (select x->>'app_id' from jsonb_array_elements(p_open) x where x->>'app_id' is not null);
    for r in select * from jsonb_array_elements(p_open) limit 500 loop
      continue when coalesce(r->>'app_id', '') = '' or coalesce(trim(r->>'title'), '') = '';
      insert into agent_bubbles (device_id, app_id, title, due, urgency, status)
        values (d, left(r->>'app_id', 40), left(r->>'title', 48), left(r->>'due', 40), left(r->>'urgency', 10), 'open')
      on conflict (device_id, app_id) do update set title = excluded.title, due = excluded.due, urgency = excluded.urgency, updated_at = now()
        where agent_bubbles.status in ('open', 'closing')
          and (agent_bubbles.title, agent_bubbles.due, agent_bubbles.urgency) is distinct from (excluded.title, excluded.due, excluded.urgency);
    end loop;
  end if;

  delete from agent_bubbles where device_id = d and status = 'done' and done_at < now() - interval '7 days';
  delete from agent_grants where expires_at < now();
  delete from agent_codes where expires_at < now();

  return json_build_object(
    'pending', (select coalesce(json_agg(json_build_object('id', b.id, 'title', b.title, 'note', b.note, 'due', b.due,
        'urgency', b.urgency, 'agent', t.name) order by b.created_at), '[]')
      from agent_bubbles b left join agent_tokens t on t.id = b.agent_id where b.device_id = d and b.status = 'pending'),
    'closing', (select coalesce(json_agg(app_id), '[]') from agent_bubbles where device_id = d and status = 'closing'),
    'agents', agent_agents(d),
    'mirror', mirror,
    'code', (select json_build_object('code', code, 'expires_at', expires_at) from agent_codes where device_id = d limit 1));
end $$;

-- ---------- called by the server (OAuth) ----------
create or replace function agent_client_register(p_name text, p_redirect_uris text[]) returns json
language plpgsql security definer set search_path = public, pg_temp as $$
declare u text; c text := 'tpc_' || left(agent_rand(), 32);
  n text := left(regexp_replace(trim(coalesce(p_name, '')), '\s+', ' ', 'g'), 60);
begin
  if p_redirect_uris is null or cardinality(p_redirect_uris) not between 1 and 10 then perform agent_err('invalid_redirect_uri'); end if;
  foreach u in array p_redirect_uris loop
    if length(u) > 500 or u !~* '^[a-z][a-z0-9+.-]*:' or u ~* '^(javascript|data|vbscript|file):' or u ~ '#'
       or (u ~* '^http:' and u !~* '^http://(localhost|127\.0\.0\.1|\[::1\])([:/?]|$)') then
      perform agent_err('invalid_redirect_uri');
    end if;
  end loop;
  if (select count(*) from agent_clients where created_at > now() - interval '1 hour') >= 1000 then perform agent_err('rate_limited'); end if;
  delete from agent_clients cl where coalesce(cl.used_at, cl.created_at) < now() - interval '30 days'
    and not exists (select 1 from agent_tokens t where t.client_id = cl.id);
  if n = '' then n := 'An agent'; end if;
  insert into agent_clients (id, name, redirect_uris) values (c, n, p_redirect_uris);
  return json_build_object('client_id', c, 'client_name', n, 'redirect_uris', p_redirect_uris);
end $$;

create or replace function agent_client_get(p_client text) returns json
language sql stable security definer set search_path = public, pg_temp as $$
  select json_build_object('client_id', id, 'client_name', name, 'redirect_uris', redirect_uris) from agent_clients where id = p_client
$$;

create or replace function agent_authorize(p_client text, p_redirect text, p_challenge text, p_scopes text[], p_code text, p_ip text) returns json
language plpgsql security definer set search_path = public, pg_temp as $$
declare cl agent_clients; pc agent_codes; sc text[]; g text := agent_rand(); v_ip text := left(coalesce(p_ip, '?'), 64);
begin
  select * into cl from agent_clients where id = p_client;
  if cl.id is null then perform agent_err('invalid_client'); end if;
  if not (p_redirect = any(cl.redirect_uris)) then perform agent_err('invalid_redirect_uri'); end if;
  if p_challenge is null or p_challenge !~ '^[A-Za-z0-9_-]{43,128}$' then perform agent_err('invalid_request'); end if;
  delete from agent_misses where at < now() - interval '1 hour';
  if (select count(*) from agent_misses where ip = v_ip and at > now() - interval '10 minutes') >= 10
     or (select count(*) from agent_misses where at > now() - interval '10 minutes') >= 300 then
    perform agent_err('rate_limited');
  end if;
  delete from agent_codes where expires_at < now();
  select * into pc from agent_codes where code = trim(coalesce(p_code, ''));
  if pc.code is null then
    insert into agent_misses (ip) values (v_ip);
    return json_build_object('error', 'bad_code');               -- returned, not raised, so the miss is kept
  end if;
  sc := agent_scopes(p_scopes);
  sc := case when cardinality(sc) = 0 then pc.scopes else (select coalesce(array_agg(x order by x), '{}') from unnest(sc) x where x = any(pc.scopes)) end;
  if cardinality(sc) = 0 then sc := pc.scopes; end if;
  delete from agent_codes where code = pc.code;                    -- each code works once
  insert into agent_grants (code_hash, client_id, redirect_uri, challenge, device_id, scopes, expires_at)
    values (agent_h(g), cl.id, p_redirect, p_challenge, pc.device_id, sc, now() + interval '5 minutes');
  update agent_clients set used_at = now() where id = cl.id;
  return json_build_object('code', g, 'scopes', sc);
end $$;

create or replace function agent_issue(t agent_tokens) returns json
language plpgsql security definer set search_path = public, pg_temp as $$
declare a text := 'tpa_' || agent_rand(); r text := 'tpr_' || agent_rand();
begin
  update agent_tokens set access_hash = agent_h(a), refresh_hash = agent_h(r), access_exp = now() + interval '1 hour' where id = t.id;
  return json_build_object('access_token', a, 'token_type', 'Bearer', 'expires_in', 3600, 'refresh_token', r,
    'scope', array_to_string(array(select 'bubbles:' || x from unnest(t.scopes) x), ' '));
end $$;

-- p_challenge is base64url(sha256(code_verifier)), worked out by the server
create or replace function agent_token_exchange(p_code text, p_client text, p_redirect text, p_challenge text) returns json
language plpgsql security definer set search_path = public, pg_temp as $$
declare g agent_grants; t agent_tokens; n text;
begin
  delete from agent_grants where code_hash = agent_h(coalesce(p_code, '')) returning * into g;
  if g.code_hash is null or g.expires_at < now() or g.client_id <> coalesce(p_client, '') or g.redirect_uri <> coalesce(p_redirect, '')
     or g.challenge <> coalesce(p_challenge, '') then
    perform agent_err('invalid_grant');
  end if;
  select name into n from agent_clients where id = g.client_id;
  -- the same agent connecting again replaces its old connection instead of adding a second one
  select * into t from agent_tokens where device_id = g.device_id and client_id = g.client_id limit 1;
  if t.id is null then
    if (select count(*) from agent_tokens where device_id = g.device_id) >= 20 then perform agent_err('too_many'); end if;
    insert into agent_tokens (device_id, kind, name, client_id, scopes) values (g.device_id, 'oauth', coalesce(n, 'An agent'), g.client_id, g.scopes) returning * into t;
  else
    update agent_tokens set scopes = g.scopes, name = coalesce(n, name) where id = t.id returning * into t;
  end if;
  return agent_issue(t);
end $$;

create or replace function agent_token_refresh(p_refresh text, p_client text) returns json
language plpgsql security definer set search_path = public, pg_temp as $$
declare t agent_tokens;
begin
  select * into t from agent_tokens where refresh_hash = agent_h(coalesce(p_refresh, '')) and kind = 'oauth';
  if t.id is null or (p_client is not null and p_client <> '' and t.client_id <> p_client) then perform agent_err('invalid_grant'); end if;
  return agent_issue(t);
end $$;

-- ---------- called by the server (MCP and REST), with an agent's token ----------
create or replace function agent_call(p_token text, p_op text, p_args jsonb default '{}') returns json
language plpgsql security definer set search_path = public, pg_temp as $$
declare t agent_tokens; b agent_bubbles; r jsonb; out json[] := '{}'; ti text; n int;
begin
  select * into t from agent_tokens where access_hash = agent_h(coalesce(p_token, ''));
  if t.id is null or (t.kind = 'oauth' and t.access_exp < now()) then perform agent_err('unauthorized'); end if;
  if t.win_start < now() - interval '1 minute' then
    update agent_tokens set win_start = now(), win_count = 1, used_at = now() where id = t.id;
  elsif t.win_count >= 60 then
    perform agent_err('rate_limited');
  else
    update agent_tokens set win_count = win_count + 1, used_at = now() where id = t.id;
  end if;

  if p_op = 'create' then
    if not ('add' = any(t.scopes)) then perform agent_err('forbidden'); end if;
    if jsonb_typeof(p_args->'items') <> 'array' or jsonb_array_length(p_args->'items') not between 1 and 50 then perform agent_err('bad_request'); end if;
    select count(*) into n from agent_bubbles where device_id = t.device_id and status = 'pending';
    if n + jsonb_array_length(p_args->'items') > 200 then perform agent_err('too_many_pending'); end if;
    if (select count(*) from agent_bubbles where agent_id = t.id and created_at > now() - interval '1 day') >= 500 then perform agent_err('rate_limited'); end if;
    for r in select * from jsonb_array_elements(p_args->'items') loop
      ti := left(trim(regexp_replace(coalesce(r->>'title', ''), '\s+', ' ', 'g')), 48);
      if ti = '' then perform agent_err('bad_request'); end if;
      insert into agent_bubbles (device_id, title, note, due, urgency, status, agent_id, from_agent)
        values (t.device_id, ti, nullif(left(trim(coalesce(r->>'note', '')), 300), ''), nullif(left(trim(coalesce(r->>'due', '')), 40), ''),
                nullif(left(lower(trim(coalesce(r->>'urgency', ''))), 10), ''), 'pending', t.id, true)
        returning * into b;
      out := out || agent_bubble_json(b, t.name);
    end loop;
    return json_build_object('bubbles', array_to_json(out));

  elsif p_op = 'list' then
    if not ('read' = any(t.scopes)) then perform agent_err('forbidden'); end if;
    return json_build_object(
      'bubbles', (select coalesce(json_agg(agent_bubble_json(x, a.name) order by x.created_at), '[]')
        from agent_bubbles x left join agent_tokens a on a.id = x.agent_id
        where x.device_id = t.device_id and x.status in ('pending', 'open', 'closing')),
      'app_seen_at', (select seen_at from agent_devices where id = t.device_id));

  elsif p_op = 'complete' then
    if not ('complete' = any(t.scopes)) then perform agent_err('forbidden'); end if;
    begin
      select * into b from agent_bubbles where device_id = t.device_id and id = (p_args->>'id')::uuid;
    exception when invalid_text_representation then perform agent_err('not_found');
    end;
    if b.id is null or b.status = 'done' and b.done_at < now() - interval '1 day' then perform agent_err('not_found'); end if;
    if b.status = 'pending' then         -- never reached the app: nothing to pop there
      update agent_bubbles set status = 'done', done_at = now(), updated_at = now() where id = b.id returning * into b;
    elsif b.status = 'open' then
      update agent_bubbles set status = 'closing', updated_at = now() where id = b.id returning * into b;
    end if;
    return json_build_object('bubble', agent_bubble_json(b, (select name from agent_tokens where id = b.agent_id)));

  elsif p_op = 'whoami' then
    return json_build_object('name', t.name, 'scopes', t.scopes);
  end if;
  perform agent_err('bad_request');
  return null;
end $$;

-- only these can be called with the public key
revoke all on function agent_h(text), agent_rand(), agent_err(text), agent_scopes(text[]), agent_dev(uuid, text),
  agent_agents(uuid), agent_bubble_json(agent_bubbles, text), agent_issue(agent_tokens) from public, anon, authenticated;
revoke all on function agent_device_new(), agent_pair_code(uuid, text, text[]), agent_pair_cancel(uuid, text), agent_key_new(uuid, text, text, text[]),
  agent_revoke(uuid, text, uuid), agent_unpair(uuid, text), agent_sync(uuid, text, jsonb, jsonb, jsonb),
  agent_client_register(text, text[]), agent_client_get(text), agent_authorize(text, text, text, text[], text, text),
  agent_token_exchange(text, text, text, text), agent_token_refresh(text, text), agent_call(text, text, jsonb) from public;
grant execute on function agent_device_new(), agent_pair_code(uuid, text, text[]), agent_pair_cancel(uuid, text), agent_key_new(uuid, text, text, text[]),
  agent_revoke(uuid, text, uuid), agent_unpair(uuid, text), agent_sync(uuid, text, jsonb, jsonb, jsonb),
  agent_client_register(text, text[]), agent_client_get(text), agent_authorize(text, text, text, text[], text, text),
  agent_token_exchange(text, text, text, text), agent_token_refresh(text, text), agent_call(text, text, jsonb) to anon, authenticated;

notify pgrst, 'reload schema';
