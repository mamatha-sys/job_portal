-- ---------------------------------------------------------------------
-- 0178 - an Education / Medical / Manufacturing recruiter sees their own department's Talent Pool only
-- (founder 2026-12-23: "only medical vallaki alaa kanipinchali"; departments are a BDE's and the Admin's choice)
--
--   BDE's data is BDE's only (founder 2026-12-23): what a BDE imported or holds is not shown to other recruiters.
--   pool_is_limited(r)    every recruiter (an Admin is not one)
--   pool_visible_ids(r)   BDE: as 0173. Others: not the BDE's people. A department recruiter also not the other two departments'.
--                         A person's department is the one chosen at import, else that of whoever imported or holds them;
--                         with neither (a website or chatbot registration) they are nobody else's, and stay visible.
--                         Own candidates and people who applied to their jobs are always visible.
-- Applied by the list, detail and page-load queries, as 0173 is (an import must still see everybody to find duplicates).
-- ---------------------------------------------------------------------
create or replace function pool_is_limited(p_recruiter_id text) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from recruiters where id = p_recruiter_id);
$$;

create or replace function pool_visible_ids(p_recruiter_id text) returns setof text
language sql stable security definer set search_path = public as $$
  with me as (select id, department from recruiters where id = p_recruiter_id)
  select bde_visible_ids(p_recruiter_id) where exists (select 1 from me where department = 'BDE')
  union all
  select c.id from me
    join candidates c on true
    left join candidate_imports i on i.id = c.import_id
    left join recruiters h on h.id = coalesce(i.recruiter_id, c.owner_recruiter_id)
   where coalesce(me.department, '') <> 'BDE'
     and ((coalesce(h.department, '') <> 'BDE'
           and (coalesce(me.department, '') not in ('Education', 'Medical', 'Manufacturing')
                or coalesce(nullif(c.pool_department, ''),
                            case when h.department in ('Education', 'Medical', 'Manufacturing') then h.department end,
                            me.department) = me.department))
          or c.owner_recruiter_id = me.id or i.recruiter_id = me.id
          or c.id in (select a.candidate_id from applications a left join jobs j on j.id = a.job_id
                       where a.recruiter_id = me.id or j.recruiter_id = me.id));
$$;

grant execute on function pool_is_limited(text) to app_api;
grant execute on function pool_visible_ids(text) to app_api;

create or replace function client_resume_can(p_candidate_id text) returns boolean
language sql stable as $$
  select app_is_admin()
      or (app_role() = 'recruiter'
          and exists (select 1 from candidates c where c.id = p_candidate_id)
          and ((select not pool_is_limited(app_recruiter_id()))
               or p_candidate_id in (select pool_visible_ids(app_recruiter_id()))));
$$;
