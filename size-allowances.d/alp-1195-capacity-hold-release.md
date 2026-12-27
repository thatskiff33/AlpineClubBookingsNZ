# File-size allowance for ALP-1195 (releasing a capacity hold)

file: src/app/api/admin/bookings/[id]/capacity-hold/route.ts
lines: 394
reason: the release's write now names what it read, its lost claim has its own
  answer, and one import wraps. Placing and releasing a hold mirror each other
  in this route, so moving one of them out would separate the two halves of
  one rule.
