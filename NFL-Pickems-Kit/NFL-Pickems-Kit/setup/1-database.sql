-- NFL Playoff Pickems: database setup
-- 1) Change the two values marked CHANGE ME. 2) Paste this whole file into Supabase > SQL Editor. 3) Run.
-- Safe to run again: it keeps players and picks.
drop table if exists setup_values;
create temp table setup_values as select
  'https://YOUR-PROJECT.supabase.co'    as project_url,        -- CHANGE ME: your Supabase project URL
  'you@example.com'                     as commissioner_email, -- CHANGE ME: the email you will sign up with
  'https://butbrooo.com/NFLPickems/'    as site_url;           -- your page, with the slash at the end

do $$ begin
  if exists (select 1 from setup_values where project_url like '%YOUR-PROJECT%' or commissioner_email = 'you@example.com')
  then raise exception 'Change the two CHANGE ME values at the top of this file, then run it again.'; end if;
end $$;

create extension if not exists pg_cron;
create extension if not exists pg_net;

create table if not exists settings (
  id int primary key default 1 check (id = 1),
  phase text not null default 'w17' check (phase in ('w17','w18','playoffs')),
  signups boolean not null default true,
  commish_email text not null, fn_url text not null, site_url text not null,
  cron_secret text not null default gen_random_uuid()::text || gen_random_uuid()::text,
  vapid jsonb, synced_at timestamptz, sync_error text, ran_at timestamptz);
create table if not exists players (
  id uuid primary key, first text not null, last text not null, phone text, email text,
  prefs jsonb not null default '{}', paid boolean not null default false, demo boolean not null default false,
  created_at timestamptz not null default now());
create table if not exists games (
  id text primary key, phase text not null, round text not null, away text not null, home text not null,
  away_name text not null, home_name text not null, kickoff timestamptz not null, tbd boolean not null default false,
  spread numeric, total numeric, a_score int not null default 0, h_score int not null default 0,
  status text not null default 'pre', detail text, manual_line boolean not null default false, manual_score boolean not null default false);
create table if not exists picks (
  player uuid not null references players on delete cascade, game text not null references games on delete cascade,
  s text check (s in ('A','H')), t text check (t in ('O','U')), spread numeric, total numeric,
  updated_at timestamptz not null default now(), primary key (player, game));
create table if not exists ties (
  player uuid not null references players on delete cascade, phase text not null,
  props jsonb not null default '{}', total int, at timestamptz not null default now(), primary key (player, phase));
create table if not exists prop_results (phase text primary key, res jsonb not null, manual boolean not null default false, at timestamptz not null default now());
create table if not exists subs (
  endpoint text primary key, player uuid not null references players on delete cascade,
  p256dh text not null, auth text not null, created_at timestamptz not null default now());
create table if not exists alerts (id bigint generated always as identity primary key, body text not null, aud text not null, n int not null, at timestamptz not null default now());
create table if not exists outbox (
  id bigint generated always as identity primary key, player uuid not null references players on delete cascade,
  key text not null, title text not null, body text not null, created_at timestamptz not null default now(),
  claimed_at timestamptz, tries int not null default 0, via text, error text, unique (player, key));

-- Nobody reads or writes tables directly. Everything goes through the functions below.
do $$ declare t text; begin
  foreach t in array array['settings','players','games','picks','ties','prop_results','subs','alerts','outbox'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon, authenticated', t);
  end loop; end $$;

insert into settings (id, commish_email, fn_url, site_url)
  select 1, lower(trim(commissioner_email)), rtrim(trim(project_url), '/') || '/functions/v1/pickems', trim(site_url) from setup_values
  on conflict (id) do update set commish_email = excluded.commish_email, fn_url = excluded.fn_url, site_url = excluded.site_url;

-- ---------- helpers ----------
create or replace function poke() returns void language plpgsql security definer set search_path = public as $$
declare c settings; begin
  select * into c from settings;
  perform net.http_post(url := c.fn_url, body := '{}'::jsonb,
    headers := jsonb_build_object('Content-Type','application/json','x-cron-secret',c.cron_secret), timeout_milliseconds := 50000);
exception when others then raise warning 'poke failed: %', sqlerrm; end $$;

create or replace function is_commish() returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from players p, settings s where p.id = auth.uid() and lower(p.email) = s.commish_email) $$;
create or replace function need_commish() returns void language plpgsql stable security definer set search_path = public as $$
begin if not is_commish() then raise exception 'Only the commissioner can do that.'; end if; end $$;

create or replace function pref(p players, k text) returns boolean language sql immutable as $$
  select coalesce((p.prefs->>k)::boolean, k in ('push','email','conf','kick','miss','r24','r1','r15')) $$;
create or replace function num(n numeric) returns text language sql immutable as $$
  select case when n = trunc(n) then trunc(n)::text else trim(trailing '0' from n::text) end $$;
create or replace function sgn(n numeric) returns text language sql immutable as $$
  select case when n > 0 then '+' || num(n) when n < 0 then '−' || num(-n) else 'PK' end $$;
create or replace function pick_text(g games, s text, t text) returns text language sql immutable as $$
  select coalesce(nullif(concat_ws(', ',
    case s when 'A' then g.away_name || ' ' || sgn(-g.spread) when 'H' then g.home_name || ' ' || sgn(g.spread) end,
    case t when 'O' then 'Over ' || num(g.total) when 'U' then 'Under ' || num(g.total) end), ''), 'No pick') $$;
create or replace function finale() returns text language sql stable security definer set search_path = public as $$
  select g.id from games g, settings s where g.phase = s.phase and (s.phase <> 'playoffs' or g.round = 'Super Bowl')
  order by g.kickoff desc, g.id desc limit 1 $$;
create or replace function missing(pid uuid, k timestamptz) returns int language sql stable security definer set search_path = public as $$
  select count(*)::int from games g join settings s on s.phase = g.phase left join picks x on x.game = g.id and x.player = pid
  where g.kickoff = k and g.spread is not null and (x.s is null or x.t is null) $$;

-- ---------- what players can do ----------
create or replace function state() returns jsonb language plpgsql stable security definer set search_path = public as $$
declare me players; c settings; adm boolean; fin text; flock boolean; nk timestamptz; begin
  if auth.uid() is null then raise exception 'Please sign in.'; end if;
  select * into c from settings; select * into me from players where id = auth.uid();
  if me.id is null then return jsonb_build_object('joined', false, 'signups', c.signups, 'now', now()); end if;
  adm := is_commish(); fin := finale(); flock := coalesce((select now() >= kickoff from games where id = fin), false);
  select min(kickoff) into nk from games where phase = c.phase and kickoff > now() and spread is not null;
  return jsonb_build_object('joined', true, 'now', now(), 'phase', c.phase, 'signups', c.signups, 'synced', c.synced_at,
    'vapid', c.vapid->>'pub', 'finale', fin,
    'me', jsonb_build_object('id', me.id, 'first', me.first, 'last', me.last, 'phone', me.phone, 'email', me.email, 'prefs', me.prefs, 'admin', adm,
      'subs', (select count(*) from subs where player = me.id)),
    'games', coalesce((select jsonb_agg(jsonb_build_object('id', g.id, 'round', g.round, 'a', g.away, 'h', g.home, 'an', g.away_name, 'hn', g.home_name, 'k', g.kickoff, 'tbd', g.tbd,
        'hs', g.spread, 'tot', g.total, 'as', g.a_score, 'hsc', g.h_score, 'st', g.status, 'detail', g.detail, 'n', (select count(*) from picks where game = g.id)) order by g.kickoff, g.id)
      from games g where g.phase = c.phase and not (g.spread is null and g.kickoff <= now())), '[]'),
    'players', (select jsonb_agg(jsonb_build_object('id', p.id, 'name', p.first || ' ' ||
        case when exists (select 1 from players q where q.id <> p.id and lower(q.first) = lower(p.first) and lower(left(q.last,1)) = lower(left(p.last,1))) then p.last else left(p.last,1) || '.' end)
        || case when adm then jsonb_build_object('paid', p.paid, 'demo', p.demo, 'full', p.first || ' ' || p.last, 'email', p.email, 'phone', p.phone,
             'push', exists (select 1 from subs where player = p.id)) else '{}'::jsonb end order by p.created_at) from players p),
    'picks', coalesce((select jsonb_agg(jsonb_build_array(x.player, x.game, x.s, x.t, x.spread, x.total)) from picks x join games g on g.id = x.game
      where g.phase = c.phase and (x.player = me.id or g.kickoff <= now())), '[]'),
    'ties', coalesce((select jsonb_agg(jsonb_build_array(t.player, t.props, t.total, t.at)) from ties t where t.phase = c.phase and (t.player = me.id or flock)), '[]'),
    'propres', (select res from prop_results where phase = c.phase))
    || case when adm then jsonb_build_object('err', c.sync_error, 'ran', c.ran_at,
      'miss', (select count(*) from players p where not p.demo and nk is not null and missing(p.id, nk) > 0),
      'alerts', coalesce((select jsonb_agg(x) from (select jsonb_build_object('body', a.body, 'at', a.at, 'n', a.n,
          'push', (select count(*) from outbox o where o.key = 'al:' || a.id and o.via = 'push'), 'email', (select count(*) from outbox o where o.key = 'al:' || a.id and o.via = 'email'),
          'fail', (select count(*) from outbox o where o.key = 'al:' || a.id and o.via = 'none')) x from alerts a order by a.id desc limit 5) y), '[]')) else '{}'::jsonb end;
end $$;

create or replace function save_profile(first text, last text, phone text) returns void language plpgsql security definer set search_path = public as $$
declare f text := left(trim(save_profile.first), 30); l text := left(trim(save_profile.last), 30); ph text := left(trim(coalesce(save_profile.phone,'')), 25); begin
  if auth.uid() is null or coalesce(auth.jwt()->>'email','') = '' then raise exception 'Please sign in.'; end if;
  if f = '' or l = '' then raise exception 'Enter your first and last name.'; end if;
  if f ilike '[demo]%' then raise exception 'That name is reserved for demo players.'; end if;
  if not exists (select 1 from players where id = auth.uid()) then
    if not (select signups from settings) and lower(auth.jwt()->>'email') <> (select commish_email from settings) then raise exception 'Sign-ups are closed. Ask the commissioner to open them.'; end if;
    insert into players (id, first, last, phone, email) values (auth.uid(), f, l, ph, lower(auth.jwt()->>'email'));
  else update players p set first = f, last = l, phone = ph where p.id = auth.uid(); end if;
end $$;

create or replace function queue(pid uuid, k text, ttl text, msg text) returns void language sql security definer set search_path = public as $$
  insert into outbox (player, key, title, body) select pid, k, ttl, msg from players where id = pid and not demo on conflict do nothing $$;

create or replace function save_picks(p jsonb) returns jsonb language plpgsql security definer set search_path = public as $$
declare me players; g games; gid text; v jsonb; ns text; nt text; rej text[] := '{}'; ln text[] := '{}'; ph text; np jsonb; nto int; old ties; pk text; pv text; n int; begin
  select * into me from players where id = auth.uid(); if me.id is null then raise exception 'Please sign in.'; end if;
  select phase into ph from settings;
  for gid, v in select * from jsonb_each(coalesce(p->'picks','{}')) loop
    select * into g from games where id = gid and phase = ph;
    if g.id is null or now() >= g.kickoff then rej := rej || gid; continue; end if;
    ns := case when g.spread is not null and v->>'s' in ('A','H') then v->>'s' end;
    nt := case when g.total is not null and v->>'t' in ('O','U') then v->>'t' end;
    if ns is null and nt is null then delete from picks where player = me.id and game = gid;
    else
      insert into picks (player, game, s, t, spread, total) values (me.id, gid, ns, nt, g.spread, g.total)
        on conflict (player, game) do update set s = excluded.s, t = excluded.t, spread = excluded.spread, total = excluded.total, updated_at = now();
    end if;
    ln := ln || (g.away_name || ' at ' || g.home_name || ': ' || pick_text(g, ns, nt));
  end loop;
  if p ? 'props' or p ? 'total' then
    select * into g from games where id = finale();
    if g.id is null or now() >= g.kickoff then rej := rej || 'tiebreaker'::text;
    else
      select * into old from ties where player = me.id and phase = ph; np := coalesce(old.props, '{}'); nto := old.total;
      for pk, pv in select * from jsonb_each_text(coalesce(p->'props','{}')) loop
        if pk ~ '^[0-6]$' then np := np - pk; if pv in ('A','B') then np := np || jsonb_build_object(pk, pv); end if; end if;
      end loop;
      if p ? 'total' then nto := case when p->>'total' ~ '^\d{1,3}$' then (p->>'total')::int end; end if;
      if old.player is null or np <> old.props or nto is distinct from old.total then
        insert into ties (player, phase, props, total) values (me.id, ph, np, nto)
          on conflict (player, phase) do update set props = excluded.props, total = excluded.total, at = now();
      end if;
      select count(*) into n from jsonb_object_keys(np);
      ln := ln || ('Tiebreaker: ' || n || ' of 7 props' || coalesce(', ' || nto || ' total points', ''));
    end if;
  end if;
  if pref(me, 'conf') and cardinality(ln) > 0 then
    perform queue(me.id, 'conf:' || gen_random_uuid(), 'Picks submitted',
      array_to_string(ln[1:6], E'\n') || case when cardinality(ln) > 6 then E'\nand ' || cardinality(ln) - 6 || ' more' else '' end);
    perform poke();
  end if;
  return jsonb_build_object('rejected', to_jsonb(rej));
end $$;

create or replace function save_prefs(p jsonb) returns void language sql security definer set search_path = public as $$
  update players set prefs = prefs || (select coalesce(jsonb_object_agg(key, value), '{}') from jsonb_each(p)
    where key in ('push','email','conf','kick','miss','r24','r3','r1','r30','r15') and jsonb_typeof(value) = 'boolean') where id = auth.uid() $$;
create or replace function save_sub(endpoint text, p256dh text, auth_key text, hello boolean) returns void language plpgsql security definer set search_path = public as $$
begin
  if not exists (select 1 from players where id = auth.uid()) then raise exception 'Please sign in.'; end if;
  if save_sub.endpoint !~ '^https://([a-z0-9-]+\.)*(push\.apple\.com|fcm\.googleapis\.com|push\.services\.mozilla\.com|notify\.windows\.com)/' then raise exception 'This browser''s alert service is not supported.'; end if;
  insert into subs (endpoint, player, p256dh, auth) values (save_sub.endpoint, auth.uid(), save_sub.p256dh, auth_key)
    on conflict on constraint subs_pkey do update set player = excluded.player, p256dh = excluded.p256dh, auth = excluded.auth;
  if hello then perform queue(auth.uid(), 'hello:' || gen_random_uuid(), 'Alerts are on', 'You''ll hear from us before kickoff, when picks lock, and when the commissioner has news.'); perform poke(); end if;
end $$;
create or replace function drop_sub(endpoint text) returns void language sql security definer set search_path = public as $$
  delete from subs where subs.endpoint = drop_sub.endpoint and player = auth.uid() $$;
create or replace function test_alert() returns void language plpgsql security definer set search_path = public as $$
begin perform queue(auth.uid(), 'test:' || to_char(now(), 'YYYYMMDDHH24MI'), 'Test alert', 'It works. This is how your reminders will look.'); perform poke(); end $$;

-- ---------- what only the commissioner can do ----------
create or replace function admin_alert(msg text, aud text) returns int language plpgsql security definer set search_path = public as $$
declare aid bigint; cnt int; nk timestamptz; begin
  perform need_commish(); msg := left(trim(msg), 160); if msg = '' then raise exception 'Type a message first.'; end if;
  select min(g.kickoff) into nk from games g, settings s where g.phase = s.phase and g.kickoff > now() and g.spread is not null;
  insert into alerts (body, aud, n) values (msg, aud, 0) returning id into aid;
  insert into outbox (player, key, title, body) select p.id, 'al:' || aid, 'NFL Playoff Pickems', msg from players p
    where not p.demo and (aud = 'all' or (aud = 'owe' and not p.paid) or (aud = 'miss' and nk is not null and missing(p.id, nk) > 0));
  get diagnostics cnt = row_count; update alerts a set n = cnt where a.id = aid;
  perform poke(); return cnt;
end $$;
create or replace function admin_paid(pid uuid, v boolean) returns void language plpgsql security definer set search_path = public as $$
begin perform need_commish(); update players set paid = v where id = pid; end $$;
create or replace function admin_remove(pid uuid) returns void language plpgsql security definer set search_path = public as $$
begin perform need_commish(); if pid = auth.uid() then raise exception 'You can''t remove yourself.'; end if; delete from players where id = pid; end $$;
create or replace function admin_set(p jsonb) returns void language plpgsql security definer set search_path = public as $$
declare nm text; begin
  perform need_commish();
  if p ? 'signups' then update settings set signups = (p->>'signups')::boolean where id = 1; end if;
  if p ? 'phase' then
    update settings set phase = p->>'phase', synced_at = null where id = 1;
    if p->>'phase' = 'playoffs' then delete from players where demo; end if;
  end if;
  if p ? 'demo' then
    delete from players where demo;
    if (p->>'demo')::boolean then
      foreach nm in array array['Marcus T','Dana R','Eli W','Priya S','Jake M','Tori B','Owen K','Hank O'] loop
        insert into players (id, first, last, demo, paid) values (gen_random_uuid(), '[Demo] ' || split_part(nm,' ',1), split_part(nm,' ',2), true, true);
      end loop;
    end if;
  end if;
  if p ? 'sync' then update settings set synced_at = null where id = 1; end if;
  perform poke();
end $$;
create or replace function admin_game(gid text, p jsonb) returns void language plpgsql security definer set search_path = public as $$
begin
  perform need_commish();
  if p ? 'auto' then update games set manual_line = false, manual_score = false where id = gid; update settings set synced_at = null where id = 1; perform poke(); return; end if;
  if p ? 'spread' then update games set spread = (p->>'spread')::numeric, total = (p->>'total')::numeric, manual_line = true where id = gid; end if;
  if p ? 'as' then update games set a_score = (p->>'as')::int, h_score = (p->>'hs')::int, status = case when (p->>'final')::boolean then 'final' else 'live' end, detail = null, manual_score = true where id = gid; end if;
end $$;
create or replace function admin_props(res jsonb) returns void language plpgsql security definer set search_path = public as $$
begin perform need_commish();
  insert into prop_results (phase, res, manual) select phase, admin_props.res, true from settings
    on conflict on constraint prop_results_pkey do update set res = excluded.res, manual = true, at = now(); end $$;

-- ---------- background worker only ----------
create or replace function svc_begin(secret text) returns jsonb language plpgsql security definer set search_path = public as $$
declare c settings; et date := (now() at time zone 'America/New_York')::date; due boolean; fin games; begin
  select * into c from settings; if c.cron_secret is distinct from secret then return null; end if;
  update settings set ran_at = now() where id = 1;
  due := c.synced_at is null or c.synced_at < now() - interval '4 hours'
    or exists (select 1 from games where phase = c.phase and status <> 'final' and kickoff between now() - interval '8 hours' and now() + interval '4 minutes')
    or (c.synced_at < now() - interval '14 minutes 30 seconds' and exists (select 1 from games where phase = c.phase and status = 'pre' and (kickoff at time zone 'America/New_York')::date = et));
  select * into fin from games where id = finale();
  return jsonb_build_object('phase', c.phase, 'sync', due, 'vapid', c.vapid, 'site', c.site_url,
    'grade', case when fin.status = 'final' and fin.kickoff > now() - interval '24 hours'
      and not exists (select 1 from prop_results where phase = c.phase and (manual or at > now() - interval '10 minutes')) then fin.id end);
end $$;
create or replace function svc_vapid(k jsonb) returns jsonb language plpgsql security definer set search_path = public as $$
begin update settings set vapid = k where id = 1 and vapid is null; return (select vapid from settings); end $$;
create or replace function svc_apply(p_phase text, p_games jsonb, p_error text) returns void language plpgsql security definer set search_path = public as $$
declare x jsonb; begin
  if p_error is not null then update settings set sync_error = p_error where id = 1; return; end if;
  for x in select * from jsonb_array_elements(p_games) loop
    insert into games as g (id, phase, round, away, home, away_name, home_name, kickoff, tbd, spread, total, a_score, h_score, status, detail)
    values (x->>'id', p_phase, x->>'round', x->>'a', x->>'h', x->>'an', x->>'hn', (x->>'k')::timestamptz, (x->>'tbd')::boolean,
      case when (x->>'k')::timestamptz > now() then (x->>'spread')::numeric end, case when (x->>'k')::timestamptz > now() then (x->>'total')::numeric end,
      (x->>'as')::int, (x->>'hs')::int, x->>'st', x->>'detail')
    on conflict (id) do update set round = excluded.round, away = excluded.away, home = excluded.home, away_name = excluded.away_name, home_name = excluded.home_name,
      -- lines and kickoff freeze the moment the scheduled kickoff passes
      kickoff = case when now() < g.kickoff then excluded.kickoff else g.kickoff end,
      tbd = case when now() < g.kickoff then excluded.tbd else g.tbd end,
      spread = case when now() < g.kickoff and not g.manual_line then coalesce((x->>'spread')::numeric, g.spread) else g.spread end,
      total = case when now() < g.kickoff and not g.manual_line then coalesce((x->>'total')::numeric, g.total) else g.total end,
      a_score = case when g.manual_score then g.a_score else excluded.a_score end, h_score = case when g.manual_score then g.h_score else excluded.h_score end,
      status = case when g.manual_score then g.status else excluded.status end, detail = case when g.manual_score then g.detail else excluded.detail end;
  end loop;
  update settings set synced_at = now(), sync_error = null where id = 1 and phase = p_phase;
end $$;
create or replace function svc_props(p_phase text, p_res jsonb) returns void language sql security definer set search_path = public as $$
  insert into prop_results as r (phase, res) values (p_phase, p_res) on conflict (phase) do update set res = excluded.res, at = now() where not r.manual $$;
create or replace function svc_due() returns jsonb language plpgsql security definer set search_path = public as $$
declare c settings; r record; p players; m int; g games; x picks; out jsonb; begin
  select * into c from settings;
  -- demo players pick at random
  insert into picks (player, game, s, t, spread, total) select d.id, k.id, case when random() < .5 then 'A' else 'H' end, case when random() < .5 then 'O' else 'U' end, k.spread, k.total
    from players d, games k where d.demo and k.phase = c.phase and k.spread is not null and k.total is not null and k.kickoff > now() on conflict do nothing;
  insert into ties (player, phase, props, total) select d.id, c.phase, (select jsonb_object_agg(i::text, case when random() < .5 then 'A' else 'B' end) from generate_series(0,6) i where d.id is not null), 34 + floor(random()*25)::int
    from players d where d.demo and exists (select 1 from games where id = finale() and kickoff > now()) on conflict do nothing;
  -- reminders
  for r in select s.kickoff, s.n, s.one, o.k, o.m from (select kickoff, count(*)::int n, min(away_name || ' at ' || home_name) one from games
        where phase = c.phase and not tbd and spread is not null and kickoff > now() and kickoff < now() + interval '25 hours' group by kickoff) s,
      (values ('r24',1440),('r3',180),('r1',60),('r30',30),('r15',15)) o(k,m)
      where now() >= s.kickoff - make_interval(mins => o.m) and now() < s.kickoff - make_interval(mins => o.m) + interval '10 minutes' loop
    for p in select * from players where not demo loop
      m := missing(p.id, r.kickoff);
      if pref(p, r.k) and (m > 0 or not pref(p, 'miss')) then
        perform queue(p.id, r.k || ':' || extract(epoch from r.kickoff)::bigint,
          case when r.n = 1 then r.one else r.n || ' games' end || case when r.n = 1 then ' kicks off in ' else ' kick off in ' end ||
            case r.k when 'r24' then '24 hours' when 'r3' then '3 hours' when 'r1' then '1 hour' when 'r30' then '30 minutes' else '15 minutes' end,
          case when m = 0 then 'Your picks are in. You can still change them until kickoff.' when r.n = 1 then 'You''re missing a pick. Tap to get it in.' else 'You''re missing picks for ' || m || case when m = 1 then ' game.' else ' games.' end || ' Tap to get them in.' end);
      end if;
    end loop;
  end loop;
  -- kickoff alerts
  for r in select kickoff, count(*)::int n, min(id) gid from games where phase = c.phase and spread is not null and kickoff <= now() and kickoff > now() - interval '10 minutes' group by kickoff loop
    for p in select * from players where not demo loop
      if pref(p, 'kick') then
        select * into g from games where id = r.gid; x := null; select * into x from picks where player = p.id and game = r.gid;
        perform queue(p.id, 'kick:' || extract(epoch from r.kickoff)::bigint, 'Kickoff: picks are locked',
          case when r.n = 1 then g.away_name || ' at ' || g.home_name || '. Your pick: ' || pick_text(g, x.s, x.t) || '.' else r.n || ' games just started.' end || ' See what everyone picked.');
      end if;
    end loop;
  end loop;
  -- hand over unsent messages
  with q as (select id from outbox where via is null and tries < 3 and created_at > now() - interval '2 hours' and (claimed_at is null or claimed_at < now() - interval '3 minutes') order by id limit 100 for update skip locked),
  u as (update outbox o set claimed_at = now(), tries = tries + 1 from q where o.id = q.id returning o.*)
  select coalesce(jsonb_agg(jsonb_build_object('id', u.id, 'title', u.title, 'body', u.body, 'name', pl.first,
      'email', case when pref(pl, 'email') then pl.email end,
      'subs', case when pref(pl, 'push') then coalesce((select jsonb_agg(jsonb_build_object('e', b.endpoint, 'p', b.p256dh, 'a', b.auth)) from subs b where b.player = pl.id), '[]') else '[]'::jsonb end) order by u.id), '[]')
    into out from u join players pl on pl.id = u.player;
  delete from outbox where created_at < now() - interval '60 days';
  return out;
end $$;
create or replace function svc_done(p jsonb) returns void language plpgsql security definer set search_path = public as $$
begin
  update outbox o set via = x->>'via', error = x->>'error' from jsonb_array_elements(p->'sent') x where o.id = (x->>'id')::bigint;
  delete from subs where endpoint in (select jsonb_array_elements_text(p->'dead'));
end $$;

-- ---------- permissions ----------
do $$ declare f record; begin
  for f in select p.oid::regprocedure sig, p.proname n from pg_proc p where p.pronamespace = 'public'::regnamespace
    and (p.proname like 'svc\_%' or p.proname like 'admin\_%' or p.proname in ('poke','is_commish','need_commish','pref','num','sgn','pick_text','finale','missing','state','save_profile','queue','save_picks','save_prefs','save_sub','drop_sub','test_alert')) loop
    execute format('revoke all on function %s from public, anon, authenticated', f.sig);
    if f.n like 'admin\_%' or f.n in ('state','save_profile','save_picks','save_prefs','save_sub','drop_sub','test_alert') then execute format('grant execute on function %s to authenticated', f.sig); end if;
    if f.n like 'svc\_%' then execute format('grant execute on function %s to service_role', f.sig); end if;
  end loop; end $$;
grant usage on schema public to authenticated, service_role;

-- ---------- run the worker every minute ----------
select cron.schedule('pickems-tick', '* * * * *', 'select public.poke()');
select cron.schedule('pickems-cleanup', '17 9 * * *', 'delete from cron.job_run_details where end_time < now() - interval ''2 days''');
notify pgrst, 'reload schema';
select 'Database is ready' as result;
