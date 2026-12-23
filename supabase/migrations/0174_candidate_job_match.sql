-- ---------------------------------------------------------------------
-- 0174 - automatic candidate-to-job match emails
--
-- A candidate who is added, or whose resume or skills change, is matched
-- against the open jobs about an hour later and sent ONE email with only
-- the jobs that pass. OFF until an Admin switches it on. No backfill: only
-- people added or changed after this migration are ever queued.
--
--   candidate_match_queue      who is waiting to be matched (filled by trigger)
--   candidate_match_emails     each email: jobs, scores, sent / failed, provider's id
--   candidate_job_email_prefs  the candidate's own switch (ON unless turned off)
--   candidate_match_settings   one row, the Admin's switch and limits
--
-- The engine (role admin) writes; an Admin reads and sets; a candidate
-- reads and writes only their own switch.
-- ---------------------------------------------------------------------
create table if not exists candidate_match_queue (
  candidate_id  text primary key references candidates(id) on delete cascade,
  reason        text not null default 'added',
  queued_at     timestamptz not null default now(),
  not_before    timestamptz               -- put off: emailed too recently
);
create index if not exists candidate_match_queue_due on candidate_match_queue (queued_at);

create table if not exists candidate_match_emails (
  id                   text primary key,
  candidate_id         text not null references candidates(id) on delete cascade,
  to_address           text not null,
  subject              text,
  jobs                 jsonb not null default '[]'::jsonb,   -- [{id, title, score}]
  -- never "delivered": only what the provider answered when it was handed over
  status               text not null check (status in ('sending', 'sent', 'failed')),
  error                text,
  provider             text,
  provider_message_id  text,
  day                  date not null,     -- the IST day it counts against the daily cap
  created_at           timestamptz not null default now(),
  sent_at              timestamptz
);
create index if not exists candidate_match_emails_day on candidate_match_emails (day);
create index if not exists candidate_match_emails_person on candidate_match_emails (candidate_id, created_at desc);

create table if not exists candidate_job_email_prefs (
  candidate_id  text primary key references candidates(id) on delete cascade,
  enabled       boolean not null default true,
  changed_via   text not null default 'page' check (changed_via in ('page', 'email_link')),
  updated_at    timestamptz not null default now()
);

create table if not exists candidate_match_settings (
  id                  boolean primary key default true check (id),
  enabled             boolean not null default false,
  include_imported    boolean not null default false,
  min_score           int not null default 65 check (min_score between 1 and 100),
  max_jobs_per_email  int not null default 5  check (max_jobs_per_email between 1 and 20),
  per_candidate_days  int not null default 7  check (per_candidate_days between 0 and 365),
  daily_cap           int not null default 50 check (daily_cap between 0 and 5000),
  updated_by          text,
  updated_at          timestamptz not null default now()
);
insert into candidate_match_settings (id) values (true) on conflict do nothing;

/* One "new job for you" message per candidate per job (0110) includes these emails. */
alter table candidate_new_job_notices drop constraint if exists candidate_new_job_notices_source_check;
alter table candidate_new_job_notices add constraint candidate_new_job_notices_source_check
  check (source in ('profile_match', 'saved_search', 'urgent_hiring', 'saved_job', 'candidate_match'));

/* Definer: whoever adds or edits a candidate queues them, without any right on the queue itself. */
create or replace function candidate_match_enqueue() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into candidate_match_queue (candidate_id, reason)
  values (new.id, case when tg_op = 'INSERT' then 'added' else 'changed' end)
  on conflict (candidate_id) do nothing;
  return null;
end $$;

drop trigger if exists candidate_match_enqueue_insert on candidates;
create trigger candidate_match_enqueue_insert
  after insert on candidates
  for each row execute function candidate_match_enqueue();

drop trigger if exists candidate_match_enqueue_change on candidates;
create trigger candidate_match_enqueue_change
  after update of resume_text, skills, technical_skills on candidates
  for each row
  when (old.resume_text is distinct from new.resume_text
        or old.skills is distinct from new.skills
        or old.technical_skills is distinct from new.technical_skills)
  execute function candidate_match_enqueue();

alter table candidate_match_queue     enable row level security;
alter table candidate_match_emails    enable row level security;
alter table candidate_job_email_prefs enable row level security;
alter table candidate_match_settings  enable row level security;

drop policy if exists candidate_match_queue_admin on candidate_match_queue;
create policy candidate_match_queue_admin on candidate_match_queue for all
  using (app_is_admin()) with check (app_is_admin());
drop policy if exists candidate_match_emails_admin on candidate_match_emails;
create policy candidate_match_emails_admin on candidate_match_emails for all
  using (app_is_admin()) with check (app_is_admin());
drop policy if exists candidate_match_settings_admin on candidate_match_settings;
create policy candidate_match_settings_admin on candidate_match_settings for all
  using (app_is_admin()) with check (app_is_admin());
drop policy if exists candidate_job_email_prefs_own on candidate_job_email_prefs;
create policy candidate_job_email_prefs_own on candidate_job_email_prefs for all
  using (candidate_id = app_candidate_id() or app_is_admin())
  with check (candidate_id = app_candidate_id() or app_is_admin());

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'app_api') then
    grant select, insert, update, delete on candidate_match_queue to app_api;
    grant select, insert, update on candidate_match_emails to app_api;
    grant select, insert, update on candidate_job_email_prefs to app_api;
    grant select, update on candidate_match_settings to app_api;
  end if;
end $$;
