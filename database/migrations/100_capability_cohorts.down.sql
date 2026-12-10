-- Rollback of 100_capability_cohorts.sql: all rollouts revert to GLOBAL (env flag only).
DROP TABLE IF EXISTS capability_rollout_cohorts;
DROP TABLE IF EXISTS capability_rollouts;
DROP TABLE IF EXISTS capability_cohort_members;
DROP TABLE IF EXISTS capability_cohorts;
