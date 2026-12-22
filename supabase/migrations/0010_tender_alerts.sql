-- Mdaka Tender Intelligence: new tender alerts.
-- Run after 0009_guests.sql, in the Supabase SQL editor. Safe to run again.
--
-- The worker reads new government tenders from National Treasury's eTender Portal (OCDS open data,
-- https://data.etenders.gov.za) into public_tenders every few hours. Each company sets keywords
-- (and optionally categories). Every morning the send-reminders run emails each company the new
-- tenders that match, and "Add to Tender Intelligence" creates the tender in the app and has the
-- worker fetch its documents, so the checklist builds itself.

-- ================================================================ the feed
create table if not exists public.public_tenders (
  id uuid primary key default gen_random_uuid(),
  source text not null default 'etenders',
  ocid text not null unique,                 -- OCDS id, e.g. ocds-9t57fa-180925
  reference_no text,                         -- tender.title on eTenders is the tender number
  description text,
  buyer text,
  category text,                             -- goods | services | works | consultingServices
  method text,                               -- e.g. Request for Quotation
  published_on date,
  closing_at timestamptz,
  documents jsonb not null default '[]',     -- [{title, url, format}]
  search_text text generated always as (
    lower(coalesce(reference_no, '') || ' ' || coalesce(description, '') || ' ' || coalesce(buyer, ''))
  ) stored,
  first_seen_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists public_tenders_seen_idx on public.public_tenders (first_seen_at desc);
create index if not exists public_tenders_closing_idx on public.public_tenders (closing_at);

alter table public.public_tenders enable row level security;
grant select on public.public_tenders to authenticated;
drop policy if exists public_tenders_read on public.public_tenders;
create policy public_tenders_read on public.public_tenders for select to authenticated using (true);

-- A tender added from the feed remembers where it came from (no duplicates, "Already added").
alter table public.tenders add column if not exists source_ocid text;
create index if not exists tenders_source_ocid_idx on public.tenders (company_id, source_ocid) where source_ocid is not null;

-- ================================================================ what each company wants
create table if not exists public.tender_alert_settings (
  company_id uuid primary key default public.my_company_id() references public.companies (id) on delete cascade,
  enabled boolean not null default true,
  keywords text[] not null default '{}',
  exclude_keywords text[] not null default '{}',
  categories text[] not null default '{}',   -- empty = every category
  last_digest_at timestamptz,
  updated_at timestamptz not null default now(),
  check (cardinality(keywords) <= 25 and cardinality(exclude_keywords) <= 25),
  check (categories <@ array['goods', 'services', 'works', 'consultingServices'])
);
alter table public.tender_alert_settings enable row level security;
grant select, insert, delete on public.tender_alert_settings to authenticated;
grant update (enabled, keywords, exclude_keywords, categories) on public.tender_alert_settings to authenticated;
drop policy if exists tender_alert_settings_company on public.tender_alert_settings;
create policy tender_alert_settings_company on public.tender_alert_settings for all to authenticated
  using (company_id = public.my_company_id()) with check (company_id = public.my_company_id());

-- Tidy keywords (lower case, trimmed, no duplicates or blanks); guests sign up first.
create or replace function public._tender_alert_settings_guard() returns trigger
language plpgsql set search_path = public
as $$
begin
  if current_user = 'authenticated' and public.is_guest() then
    raise exception 'Sign up free to get new tender alerts.' using errcode = 'P0001';
  end if;
  new.keywords := coalesce((select array_agg(distinct k order by k) from (
      select lower(trim(x)) k from unnest(new.keywords) x) s where length(k) between 2 and 60), '{}');
  new.exclude_keywords := coalesce((select array_agg(distinct k order by k) from (
      select lower(trim(x)) k from unnest(new.exclude_keywords) x) s where length(k) between 2 and 60), '{}');
  new.updated_at := now();
  if tg_op = 'UPDATE' and current_user = 'authenticated' then new.last_digest_at := old.last_digest_at; end if;
  return new;
end $$;
drop trigger if exists tender_alert_settings_guard on public.tender_alert_settings;
create trigger tender_alert_settings_guard before insert or update on public.tender_alert_settings
for each row execute function public._tender_alert_settings_guard();

-- Which feed tenders were already emailed to which company.
create table if not exists public.tender_alert_log (
  company_id uuid not null references public.companies (id) on delete cascade,
  public_tender_id uuid not null references public.public_tenders (id) on delete cascade,
  sent_at timestamptz not null default now(),
  primary key (company_id, public_tender_id)
);
alter table public.tender_alert_log enable row level security;   -- service role only

-- ================================================================ matching
-- A keyword matches the start of a word: "software" finds "Software development"; "app" also finds
-- "application". Exclusions knock a tender out the same way.
create or replace function public._word_pattern(k text) returns text
language sql immutable as $$ select '\m' || regexp_replace(k, '([.*+?^${}()|\[\]\\])', '\\\1', 'g') $$;

create or replace function public._tender_matches_settings(t public.public_tenders, s public.tender_alert_settings)
returns boolean language sql stable set search_path = public
as $$
  select cardinality(s.keywords) > 0
     and exists (select 1 from unnest(s.keywords) k where t.search_text ~ public._word_pattern(k))
     and not exists (select 1 from unnest(s.exclude_keywords) k where t.search_text ~ public._word_pattern(k))
     and (cardinality(s.categories) = 0 or t.category = any(s.categories))
$$;

-- For the app: open feed tenders from the last p_days, the ones matching this company's alerts first.
-- p_all = true lists every new tender (to browse or to try keywords before saving).
create or replace function public.my_tender_matches(p_days int default 14, p_all boolean default false,
                                                    p_keywords text[] default null)
returns table (id uuid, ocid text, reference_no text, description text, buyer text, category text, method text,
               published_on date, closing_at timestamptz, documents jsonb, first_seen_at timestamptz,
               matches boolean, added_tender_id uuid)
language sql stable security definer set search_path = public
as $$
  with s as (
    select coalesce(p_keywords, x.keywords, '{}') keywords, coalesce(x.exclude_keywords, '{}') exclude_keywords,
           coalesce(x.categories, '{}') categories
      from (select 1) one left join public.tender_alert_settings x on x.company_id = public.my_company_id()
  ), m as (
    select t.*, (select (cardinality(s.keywords) > 0
                   and exists (select 1 from unnest(s.keywords) k where t.search_text ~ public._word_pattern(lower(trim(k))))
                   and not exists (select 1 from unnest(s.exclude_keywords) k where t.search_text ~ public._word_pattern(k))
                   and (cardinality(s.categories) = 0 or t.category = any(s.categories))) from s) as matches
      from public.public_tenders t
     where t.first_seen_at > now() - make_interval(days => least(greatest(p_days, 1), 60))
       and (t.closing_at is null or t.closing_at > now())
  )
  select m.id, m.ocid, m.reference_no, m.description, m.buyer, m.category, m.method, m.published_on, m.closing_at,
         m.documents, m.first_seen_at, m.matches,
         (select tt.id from public.tenders tt where tt.company_id = public.my_company_id() and tt.source_ocid = m.ocid limit 1)
    from m
   where public.my_company_id() is not null and (p_all or m.matches)
   order by m.matches desc, m.first_seen_at desc, m.closing_at nulls last
   limit 300
$$;
revoke execute on function public.my_tender_matches(int, boolean, text[]) from public, anon;
grant execute on function public.my_tender_matches(int, boolean, text[]) to authenticated;

-- ================================================================ the morning email (service role)
-- Companies due a digest: alerts on, keywords set, someone on the reminder list, not yet sent today
-- (South African time) and it's 07:00 or later. Returns each company's new matches since the last one.
drop function if exists public.claim_tender_alerts(int);
-- p_force (tests, or a manual send): ignore the 07:00 and once-a-day rules.
create or replace function public.claim_tender_alerts(p_max int default 25, p_force boolean default false) returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  today date := (now() at time zone 'Africa/Johannesburg')::date;
  result jsonb;
begin
  if not p_force and extract(hour from now() at time zone 'Africa/Johannesburg') < 7 then return '[]'::jsonb; end if;

  select coalesce(jsonb_agg(g order by g->>'company_name'), '[]'::jsonb) into result from (
    select jsonb_build_object(
      'company_id', c.id,
      'company_name', c.name,
      'keywords', s.keywords,
      'recipients', (select jsonb_agg(jsonb_build_object('email', r.email, 'name', coalesce(r.name, '')) order by r.created_at)
                       from public.reminder_recipients r where r.company_id = c.id),
      'total', m.total,
      'tenders', m.tenders
    ) g
    from public.tender_alert_settings s
    join public.companies c on c.id = s.company_id
    cross join lateral (
      select count(*) as total,
             coalesce(jsonb_agg(jsonb_build_object(
               'id', t.id, 'ocid', t.ocid, 'reference_no', t.reference_no, 'description', t.description,
               'buyer', t.buyer, 'category', t.category, 'method', t.method, 'closing_at', t.closing_at,
               'document_count', jsonb_array_length(t.documents))
               order by t.closing_at nulls last) filter (where t.rn <= p_max), '[]'::jsonb) as tenders
        from (select t0.*, row_number() over (order by t0.closing_at nulls last) rn
                from public.public_tenders t0
               where t0.first_seen_at > coalesce(s.last_digest_at, now() - interval '2 days')
                 and (t0.closing_at is null or t0.closing_at > now() + interval '1 day')
                 and public._tender_matches_settings(t0, s)
                 and not exists (select 1 from public.tender_alert_log l where l.company_id = c.id and l.public_tender_id = t0.id)) t
    ) m
    where s.enabled and cardinality(s.keywords) > 0
      and (p_force or s.last_digest_at is null or (s.last_digest_at at time zone 'Africa/Johannesburg')::date < today)
      and exists (select 1 from public.reminder_recipients r where r.company_id = c.id)
  ) x;
  return result;
end $$;

-- After a company's email: remember what was sent. An empty list (nothing matched) still moves the
-- digest date on, so the company is checked again tomorrow, not every hour today.
create or replace function public.finish_tender_alerts(p_company uuid, p_tender_ids uuid[]) returns void
language sql security definer set search_path = public
as $$
  insert into public.tender_alert_log (company_id, public_tender_id)
  select p_company, unnest(p_tender_ids) on conflict do nothing;
  update public.tender_alert_settings set last_digest_at = now() where company_id = p_company;
$$;

revoke execute on function public.claim_tender_alerts(int, boolean), public.finish_tender_alerts(uuid, uuid[])
  from public, anon, authenticated;
grant execute on function public.claim_tender_alerts(int, boolean), public.finish_tender_alerts(uuid, uuid[]) to service_role;

-- ================================================================ "Add to Tender Intelligence"
-- Creates the tender from a feed row and queues its documents for the worker to download.
create table if not exists public.tender_imports (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null,
  tender_id uuid not null,
  public_tender_id uuid references public.public_tenders (id) on delete set null,
  documents jsonb not null default '[]',     -- [{title, url, format}] copied from the feed
  status text not null default 'queued' check (status in ('queued', 'downloading', 'done', 'failed')),
  error text,
  attempts int not null default 0,
  claimed_at timestamptz,
  created_at timestamptz not null default now(),
  foreign key (tender_id, company_id) references public.tenders (id, company_id) on delete cascade
);
create index if not exists tender_imports_queue_idx on public.tender_imports (created_at) where status in ('queued', 'downloading');
alter table public.tender_imports enable row level security;
grant select on public.tender_imports to authenticated;
drop policy if exists tender_imports_company on public.tender_imports;
create policy tender_imports_company on public.tender_imports for select to authenticated
  using (company_id = public.my_company_id());

create or replace function public.import_public_tender(p_id uuid) returns uuid
language plpgsql security definer set search_path = public
as $$
declare
  t public.public_tenders;
  v_company uuid := public.my_company_id();
  v_tender uuid;
begin
  if v_company is null then raise exception 'Sign in first.' using errcode = '42501'; end if;
  select * into t from public.public_tenders where id = p_id;
  if not found then raise exception 'That tender is no longer listed.' using errcode = 'P0002'; end if;

  select id into v_tender from public.tenders where company_id = v_company and source_ocid = t.ocid limit 1;
  if v_tender is not null then return v_tender; end if;   -- already added: open it

  if public.is_guest() and exists (select 1 from public.tenders where company_id = v_company) then
    raise exception 'Guests can try one tender. Sign up free to add more.' using errcode = 'P0001';
  end if;

  insert into public.tenders (company_id, reference_no, entity, description, closing_at, status, source_ocid)
  values (v_company, left(nullif(trim(t.reference_no), ''), 80), left(t.buyer, 200), left(t.description, 300),
          t.closing_at, 'reviewing', t.ocid)
  returning id into v_tender;

  insert into public.tender_imports (company_id, tender_id, public_tender_id, documents)
  values (v_company, v_tender, t.id, t.documents);
  return v_tender;
end $$;
revoke execute on function public.import_public_tender(uuid) from public, anon;
grant execute on function public.import_public_tender(uuid) to authenticated;

-- Worker queue: one tender's documents at a time; stuck for 15 minutes = claimed again; 3 attempts.
create or replace function public.claim_tender_import()
returns table (id uuid, company_id uuid, tender_id uuid, documents jsonb, attempts int)
language plpgsql security definer set search_path = public
as $$
begin
  update public.tender_imports i set status = 'failed', error = 'Gave up after 3 attempts.'
   where i.status = 'downloading' and i.claimed_at < now() - interval '15 minutes' and i.attempts >= 3;

  return query
  update public.tender_imports i
     set status = 'downloading', claimed_at = now(), attempts = i.attempts + 1
   where i.id = (
     select x.id from public.tender_imports x
      where x.status = 'queued'
         or (x.status = 'downloading' and x.claimed_at < now() - interval '15 minutes' and x.attempts < 3)
      order by x.created_at
      for update skip locked
      limit 1)
  returning i.id, i.company_id, i.tender_id, i.documents, i.attempts;
end $$;
revoke execute on function public.claim_tender_import() from public, anon, authenticated;
grant execute on function public.claim_tender_import() to service_role;

-- Feed housekeeping (called by the worker after each fetch): drop tenders closed over 30 days ago.
create or replace function public.prune_public_tenders() returns int
language sql security definer set search_path = public
as $$
  with d as (delete from public.public_tenders where closing_at < now() - interval '30 days' returning 1)
  select count(*)::int from d;
$$;
revoke execute on function public.prune_public_tenders() from public, anon, authenticated;
grant execute on function public.prune_public_tenders() to service_role;
