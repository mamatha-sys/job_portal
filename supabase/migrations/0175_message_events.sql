-- ---------------------------------------------------------------------
-- 0175 - email and SMS delivery ledger
--
-- One row per message handed (or waiting to be handed) to an email or SMS
-- provider. "accepted" is what the provider answered at hand-over.
-- "delivered" is set ONLY by a real delivery report. Counting starts when
-- this migration runs: nothing is back-filled.
--
--   message_events         the ledger. Variable NAMES only, never values;
--                          no subject, no body, no password, no code.
--   message_event_reports  each delivery report, once (replays change nothing)
--   message_outbox         email waiting for the hourly limit; the message is
--                          stored encrypted and deleted once it is handled
--   message_monitor_meta   when counting started
--
-- states: queued   waiting here (hourly limit), not handed over yet
--         accepted the provider took it; a report can still come
--         delivered / failed
--         unknown  handed over, but no report can ever come for it
-- ---------------------------------------------------------------------
create table if not exists message_events (
  id            bigint generated always as identity primary key,
  channel       text not null check (channel in ('email', 'sms')),
  type          text not null default 'other',
  recipient     text,
  template      text,
  var_names     text[] not null default '{}',
  provider      text,
  provider_ref  text,
  ack_id        text,
  message_key   text,                     -- keyed hash: the same message again is the next attempt
  state         text not null check (state in ('queued', 'accepted', 'delivered', 'failed', 'unknown')),
  attempt       int not null default 1,
  reason        text,
  accepted_at   timestamptz,
  delivered_at  timestamptz,
  failed_at     timestamptz,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
create index if not exists message_events_created on message_events (created_at desc);
create index if not exists message_events_ref on message_events (channel, provider_ref) where provider_ref is not null;
create index if not exists message_events_ack on message_events (channel, ack_id) where ack_id is not null;
create index if not exists message_events_key on message_events (message_key);
create index if not exists message_events_hour on message_events (accepted_at) where channel = 'email';

create table if not exists message_event_reports (
  id            bigint generated always as identity primary key,
  channel       text not null,
  source        text not null,
  provider_ref  text not null,
  status        text not null,
  reason        text,
  event_id      bigint references message_events(id) on delete set null,
  received_at   timestamptz not null default now(),
  unique (channel, provider_ref, status)
);

create table if not exists message_outbox (
  id            bigint generated always as identity primary key,
  message_key   text not null unique,
  event_id      bigint references message_events(id) on delete cascade,
  priority      int not null default 0,
  payload       text not null,            -- AES-GCM, never plain
  tries         int not null default 0,
  expires_at    timestamptz not null,
  claimed_at    timestamptz,
  created_at    timestamptz not null default now()
);
create index if not exists message_outbox_next on message_outbox (priority desc, created_at);

create table if not exists message_monitor_meta (
  id          boolean primary key default true check (id),
  started_at  timestamptz not null default now()
);
insert into message_monitor_meta (id) values (true) on conflict do nothing;

/* A report for a message that also sits in the bulk queue moves that row too, so a batch shows "delivered". Never backwards. */
create or replace function message_log_report(p_channel text, p_ref text, p_status text, p_error text)
returns int language plpgsql security definer set search_path = public as $$
declare n int;
begin
  if p_channel not in ('email', 'sms') or coalesce(p_ref, '') = '' then return 0; end if;
  if p_status = 'delivered' then
    update message_logs set status = 'delivered'
     where channel = p_channel and provider_ref = p_ref and status in ('sent', 'sending');
  elsif p_status = 'failed' then
    update message_logs set status = 'failed', error = left(p_error, 2000)
     where channel = p_channel and provider_ref = p_ref and status in ('sent', 'delivered', 'sending');
  else
    return 0;
  end if;
  get diagnostics n = row_count;
  return n;
end $$;

/* The bulk queue drain: as message_log_claim, leaving email rows queued while the hourly email limit is used up. */
create or replace function message_log_claim_open(p_limit int, p_email boolean)
returns setof message_logs
language sql security definer set search_path = public as $$
  update message_logs m
     set status = 'sending', attempts = m.attempts + 1
   where m.id in (
     select id from message_logs
      where status = 'queued' and (p_email or channel <> 'email')
      order by queued_at
      limit greatest(1, least(coalesce(p_limit, 20), 200))
      for update skip locked)
  returning m.*;
$$;

alter table message_events        enable row level security;
alter table message_event_reports enable row level security;
alter table message_outbox        enable row level security;
alter table message_monitor_meta  enable row level security;

drop policy if exists message_events_admin on message_events;
create policy message_events_admin on message_events for all
  using (app_is_admin()) with check (app_is_admin());
drop policy if exists message_event_reports_admin on message_event_reports;
create policy message_event_reports_admin on message_event_reports for all
  using (app_is_admin()) with check (app_is_admin());
drop policy if exists message_outbox_admin on message_outbox;
create policy message_outbox_admin on message_outbox for all
  using (app_is_admin()) with check (app_is_admin());
drop policy if exists message_monitor_meta_admin on message_monitor_meta;
create policy message_monitor_meta_admin on message_monitor_meta for select
  using (app_is_admin());

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'app_api') then
    grant select, insert, update on message_events to app_api;
    grant select, insert, update on message_event_reports to app_api;
    grant select, insert, update, delete on message_outbox to app_api;
    grant select on message_monitor_meta to app_api;
    grant execute on function message_log_report(text, text, text, text) to app_api;
    grant execute on function message_log_claim_open(int, boolean) to app_api;
  end if;
end $$;
