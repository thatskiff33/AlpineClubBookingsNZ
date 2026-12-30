# File-size allowances for ALP-1350

The rule itself is in `src/lib/group-settlement-clean-up.ts`, which Stuck States
reads too. What is left here is the wiring.

file: src/lib/cron-group-settlement-reaper.ts
lines: 1108
reason: The cancel carries whether each joiner's review was still open to the event that follows its commit, and that event's reason says so. Both belong to the expiry step this file already holds, and nothing else would use them.
