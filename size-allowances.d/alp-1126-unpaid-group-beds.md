# File-size allowances for ALP-1126

The bed release itself moved out to `src/lib/group-settlement-release.ts`, shared
by both files below. What is left in each is the part that has to sit beside the
code it guards.

file: src/lib/cron-group-settlement-reaper.ts
lines: 1089
reason: The clean-up's new phase, for beds claimed with no settlement, shares the deadline, the scan conditions and the after-release emails with the phases on either side of it, so splitting it out would export all three for one caller.

file: src/lib/group-settlement.ts
lines: 1725
reason: The card settle's give-back has to wrap the claim and the payment start it undoes, and the bank-transfer re-total sits inside that settle's own locked write, so neither can move without moving the settle itself.
