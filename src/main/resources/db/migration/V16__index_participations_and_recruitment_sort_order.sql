-- Two lookups that grew with the number of participants, found by the 2026-12 load test (load-test/).
-- Built without CONCURRENTLY: Flyway runs before the application serves requests, so there is no live
-- traffic to block.

-- A participant's invitations (ParticipantGroupRepository.findAllByAccountId) searched every participant
-- group platform-wide, unpacking each group's participations: 102 ms at 137k groups, and it runs on every
-- invitation lookup from the app. The query now uses JSONB containment on this expression, which this GIN
-- index serves: 0.03 ms on the same data. jsonb_path_ops is enough for @> and is smaller than the default
-- operator class.
CREATE INDEX IF NOT EXISTS idx_participant_groups_participations
    ON participant_groups USING GIN ((snapshot -> 'participations') jsonb_path_ops);

-- Each self-signup reads MAX(sort_order) for its recruitment while holding the study's self-signup lock
-- (RecruitmentNormalizationStore.append), so that read caps the signup rate. Without this index it scans the
-- study's whole participant list: 7 ms at 48k participants against 0.035 ms with it. It also serves the
-- ORDER BY sort_order reads, and covers recruitment_id-only lookups, so it replaces V8's single-column index.
CREATE INDEX IF NOT EXISTS recruitment_participants_recruitment_sort_order_idx
    ON recruitment_participants (recruitment_id, sort_order);
DROP INDEX IF EXISTS recruitment_participants_recruitment_idx;
