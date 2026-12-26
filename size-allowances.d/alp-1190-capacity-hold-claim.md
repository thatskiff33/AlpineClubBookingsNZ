# File-size allowance for ALP-1190

file: src/app/api/admin/bookings/[id]/capacity-hold/route.ts
lines: 379
reason: the hold's write is now guarded on what the route has just read, so the
  answer for a lost claim sits between that write and the audit row it must
  stop. Moving the claim out would part it from the read and the lock it rests on.
