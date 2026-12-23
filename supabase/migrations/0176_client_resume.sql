-- ---------------------------------------------------------------------
-- 0176 - client-ready resumes: draft, consent, review and approval
--
--   client_resumes          a recruiter's draft, built from the stored profile. Editing it never touches `candidates`.
--   resume_share_consents   the candidate's yes / no to being shared with clients. Append-only; the latest row is the answer.
--   client_resume_events    who created, edited, approved, downloaded and shared, and when. Append-only.
--
-- Who: admin; a recruiter for a candidate the candidates_read rule shows them, within the BDE limit (0173).
-- A candidate sees and sets only their own consent. Clients see none of this.
-- ---------------------------------------------------------------------

/* NOT security definer: the lookup on candidates runs under the caller's own row rules. */
create or replace function client_resume_can(p_candidate_id text) returns boolean
language sql stable as $$
  select app_is_admin()
      or (app_role() = 'recruiter'
          and exists (select 1 from candidates c where c.id = p_candidate_id)
          and ((select not bde_is_limited(app_recruiter_id()))
               or p_candidate_id in (select bde_visible_ids(app_recruiter_id()))));
$$;

create table if not exists client_resumes (
  id                text primary key,
  candidate_id      text not null references candidates(id) on delete cascade,
  client_name       text,
  template          text not null default 'classic' check (template in ('classic', 'modern', 'compact')),
  hide              jsonb not null default '{"phone":true,"email":true,"salary":true,"address":true}'::jsonb,
  content           jsonb not null,
  source_hash       text not null,          -- the profile as it was when the draft was last built from it
  revision          int not null default 1,
  status            text not null default 'draft' check (status in ('draft', 'approved')),
  approved_revision int,
  approved_by       uuid,
  approved_by_name  text,
  approved_at       timestamptz,
  created_by        uuid,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);
create index if not exists client_resumes_candidate_idx on client_resumes (candidate_id, updated_at desc);

/* Whatever code writes the row: a change to the document ends its approval. */
create or replace function client_resume_reset_approval() returns trigger
language plpgsql as $$
begin
  if new.content is distinct from old.content or new.template is distinct from old.template
     or new.hide is distinct from old.hide or new.client_name is distinct from old.client_name
     or new.candidate_id is distinct from old.candidate_id then
    new.revision := old.revision + 1;
    new.status := 'draft';
    new.approved_revision := null;
    new.approved_by := null;
    new.approved_by_name := null;
    new.approved_at := null;
  end if;
  new.updated_at := now();
  return new;
end $$;
drop trigger if exists client_resume_reset_approval on client_resumes;
create trigger client_resume_reset_approval before update on client_resumes
  for each row execute function client_resume_reset_approval();

create table if not exists resume_share_consents (
  id               bigserial primary key,
  candidate_id     text not null references candidates(id) on delete cascade,
  status           text not null check (status in ('granted', 'withdrawn')),
  method           text not null check (method in ('self', 'phone', 'email', 'whatsapp', 'in_person', 'written')),
  note             text,
  recorded_by      uuid,
  recorded_by_role text not null check (recorded_by_role in ('candidate', 'recruiter', 'admin')),
  created_at       timestamptz not null default now()
);
create index if not exists resume_share_consents_idx on resume_share_consents (candidate_id, id desc);

create table if not exists client_resume_events (
  id            bigserial primary key,
  resume_id     text not null references client_resumes(id) on delete cascade,
  candidate_id  text not null references candidates(id) on delete cascade,
  action        text not null check (action in ('created', 'edited', 'refreshed', 'approved', 'downloaded', 'shared')),
  revision      int not null,
  actor_user_id uuid,
  actor_role    text not null,
  actor_name    text,
  detail        jsonb not null default '{}'::jsonb,
  created_at    timestamptz not null default now()
);
create index if not exists client_resume_events_idx on client_resume_events (resume_id, id);

alter table client_resumes        enable row level security;
alter table client_resumes        force  row level security;
alter table resume_share_consents enable row level security;
alter table resume_share_consents force  row level security;
alter table client_resume_events  enable row level security;
alter table client_resume_events  force  row level security;

drop policy if exists client_resumes_staff on client_resumes;
create policy client_resumes_staff on client_resumes for all
  using (client_resume_can(candidate_id)) with check (client_resume_can(candidate_id));

drop policy if exists resume_share_consents_read on resume_share_consents;
create policy resume_share_consents_read on resume_share_consents for select
  using (candidate_id = app_candidate_id() or client_resume_can(candidate_id));
drop policy if exists resume_share_consents_add on resume_share_consents;
create policy resume_share_consents_add on resume_share_consents for insert
  with check (
    recorded_by = app_user_id() and recorded_by_role = app_role()
    and ((app_role() = 'candidate' and candidate_id = app_candidate_id() and method = 'self')
         or (method <> 'self' and client_resume_can(candidate_id))));

drop policy if exists client_resume_events_read on client_resume_events;
create policy client_resume_events_read on client_resume_events for select
  using (client_resume_can(candidate_id));
drop policy if exists client_resume_events_add on client_resume_events;
create policy client_resume_events_add on client_resume_events for insert
  with check (actor_user_id = app_user_id() and client_resume_can(candidate_id));

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'app_api') then
    grant execute on function client_resume_can(text) to app_api;
    grant select, insert, update on client_resumes to app_api;
    grant select, insert on resume_share_consents to app_api;
    grant select, insert on client_resume_events to app_api;
    grant usage on sequence resume_share_consents_id_seq, client_resume_events_id_seq to app_api;
  end if;
end $$;
