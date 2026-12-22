-- ---------------------------------------------------------------------
-- 0173 - BDE logins see their own team's candidates only, and imports say which department the list is for
-- (founder 2026-12-22: "bde ... vallu data pedithe adhi vallaki mathrame; tls ki valla recruiters echina data; talent pool vere education /
-- manufacturing / medical kanipinchodhu; import chese tappudu education / medical / manufacturing select chestaru")
--
--   pool_department     Education | Medical | Manufacturing, chosen at import (NULL = not said)
--   bde_is_limited(r)   recruiter r is a BDE (department 'BDE'): their lists show only their team's candidates
--   bde_visible_ids(r)  those candidates: owned by, or imported by, the BDE themself - a BDE team lead: by anyone in the BDE department
-- Applied by the list, detail and page-load queries (not a row rule: an import must still see every candidate to find duplicates).
-- ---------------------------------------------------------------------
alter table candidates add column if not exists pool_department text;
-- the HRMS seat(s) the recruiter holds (MED-1, BDE-EDU-2), sent by TeamLink; shown in the team's import table
alter table recruiters add column if not exists position_code text;
-- the team lead of the recruiter's HRMS seat (the seat it reports to), sent by TeamLink: a TL sees these recruiters' work
alter table recruiters add column if not exists tl_email text;
alter table candidate_imports add column if not exists pool_department text;
create index if not exists candidates_pool_department_idx on candidates (pool_department) where pool_department is not null;

create or replace function bde_is_limited(p_recruiter_id text) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from recruiters where id = p_recruiter_id and department = 'BDE');
$$;

create or replace function bde_visible_ids(p_recruiter_id text) returns setof text
language sql stable security definer set search_path = public as $$
  with team as (
    select r.id from recruiters r
     where r.id = p_recruiter_id
        or (r.department = 'BDE' and exists (select 1 from recruiters me where me.id = p_recruiter_id and me.is_team_lead))
  )
  select c.id from candidates c
   where c.owner_recruiter_id in (select id from team)
      or c.import_id in (select i.id from candidate_imports i where i.recruiter_id in (select id from team))
      -- people the team's lists held who were already in the portal (merged duplicates)
      or c.id in (select m.candidate_id from candidate_merge_logs m join candidate_imports i on i.id = m.import_id
                   where i.recruiter_id in (select id from team));
$$;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'app_api') then
    grant execute on function bde_is_limited(text), bde_visible_ids(text) to app_api;
  end if;
end $$;

create or replace function app_recruiter_in_scope(p_recruiter_id text) returns boolean
language sql stable security definer set search_path = public as $$
  select app_is_admin()
      or (p_recruiter_id is not null and app_role() = 'recruiter' and (
            p_recruiter_id = app_recruiter_id()
            or exists (select 1 from recruiter_assignment_history h
                        where h.ended_at is null
                          and h.recruiter_id = p_recruiter_id
                          and h.tl_id = app_recruiter_id()
                          and app_is_tl())
            or exists (select 1 from recruiters me join recruiters r on lower(r.tl_email) = lower(me.email)
                        where me.id = app_recruiter_id() and r.id = p_recruiter_id)))
$$;

-- Everyone a recruiter's list held is in the Talent Pool (founder 2026-12-22: "job role select chesi import chesaru, past data kanipinchaledu"):
-- also the people who were already in the portal when the file came (merged duplicates) and those a list noted for a job role. Before, only
-- the newly created ones carried the import mark.
create index if not exists candidate_merge_logs_candidate_idx on candidate_merge_logs (candidate_id);
create index if not exists candidate_job_interest_candidate_idx on candidate_job_interest (candidate_id);
create or replace function candidate_is_imported(p_id text)
returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
           select 1 from candidates c
            where c.id = p_id
              and (c.import_id is not null
                   or c.source_details = 'TeamLink ATS'
                   or c.source is null
                   or c.source not in ('Direct Registration', 'TeamLink Website', 'Career Site',
                                       'Walk-in Application', 'Talent Community Signup', 'Manual Entry')))
      or exists (select 1 from candidate_merge_logs g where g.candidate_id = p_id and g.import_id is not null)
      or exists (select 1 from candidate_job_interest i where i.candidate_id = p_id and i.import_id is not null)
      or exists (select 1 from email_messages m where m.candidate_id = p_id)
      or exists (select 1 from applications a where a.candidate_id = p_id and a.import_method = 'recruiter_email');
$$;
