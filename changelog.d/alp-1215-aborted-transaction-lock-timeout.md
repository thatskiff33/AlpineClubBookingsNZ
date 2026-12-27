- **The upgrade runbook now recognises every form a migration lock timeout can
  take (ALP-1215).** When a production deploy stopped because a migration could
  not get its lock, the runbook told the operator to look for the codes `P3018`
  and `55P03`. Some migrations print neither: they say only `current transaction
  is aborted`.

  [Section 2.1a](../docs/PRODUCTION_UPGRADE_RUNBOOK.md#21a-step-1320-stopped-on-a-lock-timeout)
  now shows both messages, how to confirm the cause in the PostgreSQL log, and how
  to recover. It also covers a migration that stopped part-way with some of its
  changes already made, where the usual recovery command does not work. The deploy
  script points to the section when it starts the migrations.
