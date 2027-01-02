# File-size allowances for ALP-1436

The type and its one helper are in a new module, `src/lib/linked-member-age.ts`, so that a
guest states the linked member's age (`INV-HOST-062`).

file: src/lib/booking-guests.ts
lines: 833
reason: the import; both normalisers fill the age in where they already fill in the member.
