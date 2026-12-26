# File-size allowances for ALP-1144

The rules themselves are in new modules: `src/lib/group-settlement-clean-up.ts`
and `src/lib/stuck-state-group-settlements.ts`. What is left here is the wiring.

file: src/lib/group-settlement.ts
lines: 1744
reason: The hand-back is recorded inside the claim's own locked write, from the settlement and the confirmed total that write has just read, so the call cannot move without moving the claim. Choosing the payment that may be handed back already moved to `src/lib/group-settlement-card-payment.ts`.

file: src/lib/stuck-state-dashboard.ts
lines: 1121
reason: Four lines declare the new count's two dependencies (the group rows and the club's day) in the dashboard's one dependency list, and one imports the default. The query and the rule are in `src/lib/stuck-state-group-settlements.ts`, and the old ones left with them.
