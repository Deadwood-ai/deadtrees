-- Track completion of the evaluation gate stage (evaluation_gate_v1). The stage scores the
-- upload and stores the score in v2_evaluation_gates (20261208120200_evaluation_gate.sql).
set local lock_timeout = '5s';

alter table public.v2_statuses
  add column if not exists is_evaluation_gate_done boolean not null default false;
