CREATE INDEX IF NOT EXISTS idx_gradings_submission_latest ON public.gradings (submission_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_enrollments_user_course ON public.enrollments (user_id, course_id, role);
