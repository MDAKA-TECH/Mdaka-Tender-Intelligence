-- Mdaka Tender Intelligence: Free and Pro plans, paid through Yoco.
-- Run after 0010_tender_alerts.sql, in the Supabase SQL editor. Safe to run again.
--
-- Free: 2 tenders checked by the AI and 10 questions a month, 1 reminder email address.
-- Pro (R299/month or R2,990/year, prepaid): 30 tenders, 200 questions, 3 addresses.
-- A month is a calendar month in South African time. Re-running the AI on a tender that was already
-- checked this month doesn't count again.
--
-- Yoco has no automatic monthly card charges, so Pro is prepaid: a payment adds a month or a year to
-- companies.plan_until. The billing Edge Function creates the Yoco checkout and records the payment
-- when Yoco's webhook confirms it. Reminder emails go out 7 days and 1 day before Pro ends.
-- Nothing is ever deleted when Pro ends: the company is simply back on the Free limits.

-- ================================================================ plans
alter table public.companies add column if not exists plan_until timestamptz;   -- Pro while this is in the future

create or replace function public.company_plan(p_company uuid) returns text
language sql stable security definer set search_path = public
as $$ select case when (select plan_until from public.companies where id = p_company) > now() then 'pro' else 'free' end $$;

create or replace function public.plan_limit(p_plan text, p_what text) returns int
language sql immutable as $$
  select case p_what
    when 'ai_tenders' then case p_plan when 'pro' then 30 else 2 end
    when 'questions'  then case p_plan when 'pro' then 200 else 10 end
    when 'recipients' then case p_plan when 'pro' then 3 else 1 end
  end
$$;

-- Start of this calendar month, South African time.
create or replace function public.usage_month_start() returns timestamptz
language sql stable as $$
  select date_trunc('month', now() at time zone 'Africa/Johannesburg') at time zone 'Africa/Johannesburg'
$$;

-- ================================================================ usage
create table if not exists public.usage_events (
  id bigint generated always as identity primary key,
  company_id uuid not null references public.companies (id) on delete cascade,
  kind text not null check (kind in ('ai_tender', 'question')),
  tender_id uuid,
  created_at timestamptz not null default now()
);
create index if not exists usage_events_company_idx on public.usage_events (company_id, kind, created_at desc);
alter table public.usage_events enable row level security;   -- read through my_plan(); written by triggers/RPCs only

create or replace function public.usage_count(p_company uuid, p_kind text) returns int
language sql stable security definer set search_path = public
as $$
  select case when p_kind = 'ai_tender'
    then (select count(distinct tender_id) from public.usage_events
           where company_id = p_company and kind = 'ai_tender' and created_at >= public.usage_month_start())::int
    else (select count(*) from public.usage_events
           where company_id = p_company and kind = p_kind and created_at >= public.usage_month_start())::int
  end
$$;

-- Everything the app shows on the Plan & billing page and in the sidebar.
create or replace function public.my_plan() returns jsonb
language sql stable security definer set search_path = public
as $$
  with c as (select id, plan_until, public.company_plan(id) as plan from public.companies where id = public.my_company_id())
  select jsonb_build_object(
    'plan', c.plan,
    'plan_until', c.plan_until,
    'period_start', public.usage_month_start(),
    'resets_on', (date_trunc('month', now() at time zone 'Africa/Johannesburg') + interval '1 month')::date,
    'limits', jsonb_build_object('ai_tenders', public.plan_limit(c.plan, 'ai_tenders'),
                                 'questions', public.plan_limit(c.plan, 'questions'),
                                 'recipients', public.plan_limit(c.plan, 'recipients')),
    'used', jsonb_build_object('ai_tenders', public.usage_count(c.id, 'ai_tender'),
                               'questions', public.usage_count(c.id, 'question'),
                               'recipients', (select count(*) from public.reminder_recipients r where r.company_id = c.id))
  ) from c
$$;
revoke execute on function public.my_plan() from public, anon;
grant execute on function public.my_plan() to authenticated;
revoke execute on function public.company_plan(uuid), public.usage_count(uuid, text) from public, anon;
grant execute on function public.company_plan(uuid), public.usage_count(uuid, text) to authenticated, service_role;

-- ================================================================ limit: AI checks
alter table public.tenders drop constraint if exists tenders_ai_error_kind_check;
alter table public.tenders add constraint tenders_ai_error_kind_check
  check (ai_error_kind in ('busy', 'account', 'input', 'other', 'limit'));

-- Same as 0003, plus the plan check: a tender over the month's limit is marked failed with kind
-- 'limit' (the app shows an upgrade message; after upgrading, Re-run works). A tender already checked
-- this month runs again for free.
create or replace function public.claim_tender_ai()
returns table (id uuid, company_id uuid, ai_attempts int)
language plpgsql security definer set search_path = public
as $$
declare
  cand record;
  i int;
begin
  update public.tenders t
     set ai_status = 'failed', ai_error = 'Gave up after 3 attempts. Click Re-run to try again.'
   where t.ai_status = 'running' and t.ai_claimed_at < now() - interval '20 minutes' and t.ai_attempts >= 3;

  for i in 1..20 loop
    select q.id, q.company_id into cand from public.tenders q
     where (q.ai_status = 'queued'
            or (q.ai_status = 'running' and q.ai_claimed_at < now() - interval '20 minutes' and q.ai_attempts < 3))
       and not exists (select 1 from public.tender_files f where f.tender_id = q.id and f.status in ('queued', 'extracting'))
     order by q.updated_at
     for update skip locked
     limit 1;
    if not found then return; end if;

    if exists (select 1 from public.usage_events u where u.company_id = cand.company_id and u.kind = 'ai_tender'
                and u.tender_id = cand.id and u.created_at >= public.usage_month_start())
       or public.usage_count(cand.company_id, 'ai_tender') < public.plan_limit(public.company_plan(cand.company_id), 'ai_tenders') then
      insert into public.usage_events (company_id, kind, tender_id)
      select cand.company_id, 'ai_tender', cand.id
       where not exists (select 1 from public.usage_events u where u.company_id = cand.company_id and u.kind = 'ai_tender'
                          and u.tender_id = cand.id and u.created_at >= public.usage_month_start());
      return query
      update public.tenders t
         set ai_status = 'running', ai_claimed_at = now(), ai_attempts = t.ai_attempts + 1, ai_error = null, ai_error_kind = null
       where t.id = cand.id
      returning t.id, t.company_id, t.ai_attempts;
      return;
    end if;

    update public.tenders t
       set ai_status = 'failed', ai_error_kind = 'limit',
           ai_error = format('This month''s %s AI checks on the %s plan are used up.',
                             public.plan_limit(public.company_plan(cand.company_id), 'ai_tenders'),
                             initcap(public.company_plan(cand.company_id)))
     where t.id = cand.id;
  end loop;
end $$;
revoke execute on function public.claim_tender_ai() from public, anon, authenticated;
grant execute on function public.claim_tender_ai() to service_role;

-- ================================================================ limit: questions
-- The check runs with the caller's rights (so current_user tells a person from the worker); counting
-- runs with the owner's, because people can't write usage_events.
create or replace function public._question_plan_limit() returns trigger
language plpgsql set search_path = public
as $$
declare
  p text;
begin
  if current_user = 'authenticated' then
    p := public.company_plan(new.company_id);
    if public.usage_count(new.company_id, 'question') >= public.plan_limit(p, 'questions') then
      raise exception '%', case p when 'pro'
        then 'You''ve asked this month''s 200 questions. The count starts again on the 1st.'
        else 'You''ve used this month''s 10 free questions. Upgrade to Pro for 200 a month.' end
        using errcode = 'P0001';
    end if;
  end if;
  return new;
end $$;

create or replace function public._question_count_usage() returns trigger
language plpgsql security definer set search_path = public
as $$
begin
  insert into public.usage_events (company_id, kind, tender_id) values (new.company_id, 'question', new.tender_id);
  return new;
end $$;

drop trigger if exists tender_questions_plan_limit on public.tender_questions;
create trigger tender_questions_plan_limit before insert on public.tender_questions
for each row execute function public._question_plan_limit();
drop trigger if exists tender_questions_count_usage on public.tender_questions;
create trigger tender_questions_count_usage after insert on public.tender_questions
for each row execute function public._question_count_usage();

-- ================================================================ limit: reminder addresses
create or replace function public._recipient_plan_limit() returns trigger
language plpgsql set search_path = public
as $$
begin
  if current_user = 'authenticated'
     and (select count(*) from public.reminder_recipients r where r.company_id = new.company_id)
         >= public.plan_limit(public.company_plan(new.company_id), 'recipients') then
    raise exception 'The Free plan sends reminders to 1 email address. Upgrade to Pro for up to 3.' using errcode = 'P0001';
  end if;
  return new;
end $$;
drop trigger if exists reminder_recipients_plan_limit on public.reminder_recipients;
create trigger reminder_recipients_plan_limit before insert on public.reminder_recipients
for each row execute function public._recipient_plan_limit();

revoke execute on function public._question_count_usage() from public, anon, authenticated;

-- ================================================================ payments (written by the billing function)
create table if not exists public.payments (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies (id) on delete cascade,
  created_by uuid references public.users (id) on delete set null,
  period text not null check (period in ('month', 'year')),
  amount_cents int not null check (amount_cents >= 200),
  status text not null default 'pending' check (status in ('pending', 'paid', 'failed')),
  checkout_id text unique,
  yoco_payment_id text unique,
  plan_until timestamptz,                  -- Pro ran until this date after the payment
  created_at timestamptz not null default now(),
  paid_at timestamptz
);
create index if not exists payments_company_idx on public.payments (company_id, created_at desc);
alter table public.payments enable row level security;
grant select on public.payments to authenticated;
drop policy if exists payments_company on public.payments;
create policy payments_company on public.payments for select to authenticated using (company_id = public.my_company_id());

-- Yoco confirmed a payment: extend Pro once (idempotent: a repeated webhook changes nothing).
-- The amount must match what was asked for, or nothing is applied (the payment stays pending for a look).
create or replace function public.apply_payment(p_payment uuid, p_yoco_payment_id text, p_amount_cents int)
returns timestamptz
language plpgsql security definer set search_path = public
as $$
declare
  p public.payments;
  until timestamptz;
begin
  select * into p from public.payments where id = p_payment for update;
  if not found then raise exception 'Unknown payment %', p_payment; end if;
  if p.status = 'paid' then return p.plan_until; end if;
  if p_amount_cents is distinct from p.amount_cents then
    raise exception 'Amount % does not match payment % (expected %)', p_amount_cents, p.id, p.amount_cents;
  end if;

  update public.companies c
     set plan_until = greatest(coalesce(c.plan_until, now()), now())
                      + case p.period when 'year' then interval '1 year' else interval '1 month' end
   where c.id = p.company_id
  returning c.plan_until into until;

  update public.payments
     set status = 'paid', paid_at = now(), yoco_payment_id = p_yoco_payment_id, plan_until = until
   where id = p.id;
  delete from public.plan_notices where company_id = p.company_id;   -- new end date, new reminders
  return until;
end $$;

-- ================================================================ "Pro ends soon" emails (send-reminders run)
create table if not exists public.plan_notices (
  company_id uuid not null references public.companies (id) on delete cascade,
  plan_until timestamptz not null,
  stage text not null check (stage in ('7d', '1d', 'ended')),
  sent_at timestamptz not null default now(),
  primary key (company_id, plan_until, stage)
);
alter table public.plan_notices enable row level security;

create or replace function public.claim_plan_notices() returns jsonb
language sql security definer set search_path = public
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'company_id', c.id, 'company_name', c.name, 'plan_until', c.plan_until, 'stage', s.stage,
           'recipients', (select coalesce(jsonb_agg(jsonb_build_object('email', r.email, 'name', coalesce(r.name, ''))), '[]'::jsonb)
                            from public.reminder_recipients r where r.company_id = c.id))), '[]'::jsonb)
    from public.companies c
    cross join lateral (select case
        when c.plan_until <= now() then 'ended'
        when c.plan_until <= now() + interval '1 day' then '1d'
        else '7d' end as stage) s
   where c.plan_until is not null
     and c.plan_until between now() - interval '2 days' and now() + interval '7 days'
     and extract(hour from now() at time zone 'Africa/Johannesburg') >= 7
     and not exists (select 1 from public.plan_notices n where n.company_id = c.id and n.plan_until = c.plan_until and n.stage = s.stage)
     -- a 7-day notice is pointless once the 1-day one went out
     and not (s.stage = '7d' and exists (select 1 from public.plan_notices n where n.company_id = c.id and n.plan_until = c.plan_until))
$$;

create or replace function public.finish_plan_notice(p_company uuid, p_plan_until timestamptz, p_stage text) returns void
language sql security definer set search_path = public
as $$ insert into public.plan_notices (company_id, plan_until, stage) values (p_company, p_plan_until, p_stage) on conflict do nothing $$;

revoke execute on function public.apply_payment(uuid, text, int), public.claim_plan_notices(),
  public.finish_plan_notice(uuid, timestamptz, text) from public, anon, authenticated;
grant execute on function public.apply_payment(uuid, text, int), public.claim_plan_notices(),
  public.finish_plan_notice(uuid, timestamptz, text) to service_role;

-- Giving a company Pro by hand (a pilot, a refund-in-kind), in the SQL editor:
--   update public.companies set plan_until = now() + interval '1 month' where name = 'Company name';
