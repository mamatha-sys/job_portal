-- 0174: an AI interview marked without an AI model is not a score.
-- The rules engine only matches keywords, so /finish stores no overall for it and calls this
-- instead of ai_interview_recorded: nobody is shortlisted, the recruiter is asked to review.
create or replace function ai_interview_needs_review(p_application_id text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_app       applications;
  v_job       jobs;
  v_cand_name text;
  v_recruiter text;
  v_moved     boolean := false;
  v_note      text := 'AI interview completed - needs recruiter review (not scored: no AI model)';
begin
  select * into v_app from applications where id = p_application_id;
  if not found then
    return jsonb_build_object('recorded', false, 'reason', 'no such application');
  end if;
  select * into v_job from jobs where id = v_app.job_id;
  select name into v_cand_name from candidates where id = v_app.candidate_id;

  if v_app.stage in ('applied', 'ai_screening', 'interview_scheduled', 'ai_interview_pending', 'ai_interview_in_progress') then
    perform set_config('app.stage_note', v_note, true);
    update applications set stage = 'ai_interview_done', updated_at = now() where id = p_application_id;
    v_moved := true;
  end if;

  perform app_event(p_application_id, v_app.candidate_id, 'interview.completed', v_note, 'system',
    jsonb_build_object('needsReview', true, 'from', v_app.stage,
                       'movedTo', case when v_moved then 'ai_interview_done' else null end));

  v_recruiter := coalesce(v_app.recruiter_id, v_job.recruiter_id);
  if v_recruiter is not null then
    perform notify_create(
      'ntf_' || replace(gen_random_uuid()::text, '-', ''),
      v_recruiter, 'recruiter', 'AI_INTERVIEW_COMPLETED',
      'AI interview needs review',
      format('%s completed the AI interview for %s. It was not scored - please read the answers and decide.',
             coalesce(v_cand_name, 'A candidate'), coalesce(v_job.title, 'a role')),
      v_app.job_id, p_application_id, v_app.candidate_id, null,
      jsonb_build_object('needsReview', true));
  end if;

  return jsonb_build_object('recorded', true, 'needsReview', true, 'moved', v_moved,
    'movedTo', case when v_moved then 'ai_interview_done' else v_app.stage end,
    'passed', false, 'recruiterNotified', v_recruiter is not null);
end $$;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'app_api') then
    grant execute on function ai_interview_needs_review(text) to app_api;
  end if;
end $$;
