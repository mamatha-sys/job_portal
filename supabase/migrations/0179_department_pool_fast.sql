-- ---------------------------------------------------------------------
-- 0179 - the same rule as 0178, fast: the applications of the recruiter's jobs are read once, not once per candidate
-- (0178 took 35-100 seconds for a list on 23,700 candidates).
-- ---------------------------------------------------------------------
create or replace function pool_visible_ids(p_recruiter_id text) returns setof text
language sql stable security definer set search_path = public as $$
  select bde_visible_ids(p_recruiter_id) where exists (select 1 from recruiters where id = p_recruiter_id and department = 'BDE')
  union all
  select x.id from (
    with me as materialized (
      select id, coalesce(department, '') as dept from recruiters where id = p_recruiter_id and coalesce(department, '') <> 'BDE'
    ), staff as materialized (
      select id, coalesce(department, '') as dept from recruiters
    ), applied as materialized (
      select a.candidate_id from applications a where a.recruiter_id = p_recruiter_id
      union
      select a.candidate_id from jobs j join applications a on a.job_id = j.id where j.recruiter_id = p_recruiter_id
    )
    select c.id
      from me
      cross join candidates c
      left join candidate_imports i on i.id = c.import_id
      left join staff h on h.id = coalesce(i.recruiter_id, c.owner_recruiter_id)
      left join applied ap on ap.candidate_id = c.id
     where ap.candidate_id is not null
        or c.owner_recruiter_id = p_recruiter_id or i.recruiter_id = p_recruiter_id
        or (coalesce(h.dept, '') <> 'BDE'
            and (me.dept not in ('Education', 'Medical', 'Manufacturing')
                 or coalesce(nullif(c.pool_department, ''),
                             case when h.dept in ('Education', 'Medical', 'Manufacturing') then h.dept end,
                             me.dept) = me.dept))
  ) x;
$$;
