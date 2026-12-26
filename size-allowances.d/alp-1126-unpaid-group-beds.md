# File-size allowances for ALP-1126

The bed release itself moved out to `src/lib/group-settlement-release.ts`, shared
by the first two files below. What is left in each is the part that has to sit beside the
code it guards.

file: src/lib/cron-group-settlement-reaper.ts
lines: 1161
reason: The clean-up's new phase, for beds claimed with no settlement, shares the deadline, the scan conditions and the after-release emails with the phases on either side of it, so splitting it out would export all three for one caller. The rule that keeps a group past its check-in day is one helper those phases call with the run's own counters.

file: src/lib/group-settlement.ts
lines: 1742
reason: The card settle's give-back has to wrap the claim and the payment start it undoes, and the bank-transfer re-total sits inside that settle's own locked write, so neither can move without moving the settle itself.

file: src/lib/stripe-webhook-service.ts
lines: 1600
reason: The second ask before a group refund has to sit between the first answer and the refund call it can stop, inside the handler that owns both. The alert for a group paid during its refund lives in `src/lib/group-settlement-refund-alert.ts`.
