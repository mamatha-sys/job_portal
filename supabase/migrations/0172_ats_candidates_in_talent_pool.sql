-- ---------------------------------------------------------------------
-- 0172 - the candidates brought in from the TeamLink ATS are in the Talent Pool (founder 2026-12-21: "andaru import chesina data talent pool
-- lo ravali")
--
-- The ATS candidates added to the portal (POST /api/integrations/teamlink/candidates/add-from-ats) carry the source "Career Site" with the
-- source detail "TeamLink ATS". 0153 treats "Career Site" as self-registered, so those 6,000+ people were in Find Candidates but not in the
-- Talent Pool. They were brought in, not self-registered: they count as imported. Nothing else changes.
-- ---------------------------------------------------------------------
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
      or exists (select 1 from email_messages m where m.candidate_id = p_id)
      or exists (select 1 from applications a where a.candidate_id = p_id and a.import_method = 'recruiter_email');
$$;
