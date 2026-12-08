# File-size allowance for the view-only role preview

file: src/lib/admin-permissions.ts
lines: 820
reason: The preview write test and the exact control-path exemption have to
  sit beside methodRequiresEdit and EDIT_ON_GET_PREFIXES, which stay private
  to this module. Moving them would copy those prefixes or export them, and
  either one lets the two classifiers drift.

The write refusal below is the plan's named inline check on member booking
and payment writes (ALP-381 revision 4). Each file gains its import and,
where the session check could not absorb it, one guarded return.

file: src/app/api/bookings/[id]/arrival-time/route.ts
lines: 375
reason: the view-only preview refusal has to run inside this handler,
  before its first side effect, because this route is outside requireAdmin
  and the proxy's stamped admin paths. A shared wrapper would move the
  session check these routes already own.

file: src/app/api/bookings/[id]/change-requests/route.ts
lines: 561
reason: the view-only preview refusal has to run inside this handler,
  before its first side effect, because this route is outside requireAdmin
  and the proxy's stamped admin paths. A shared wrapper would move the
  session check these routes already own.

file: src/app/api/bookings/[id]/confirm-draft/route.ts
lines: 430
reason: the view-only preview refusal has to run inside this handler,
  before its first side effect, because this route is outside requireAdmin
  and the proxy's stamped admin paths. A shared wrapper would move the
  session check these routes already own.

file: src/app/api/bookings/[id]/confirm-payment/route.ts
lines: 318
reason: the view-only preview refusal has to run inside this handler,
  before its first side effect, because this route is outside requireAdmin
  and the proxy's stamped admin paths. A shared wrapper would move the
  session check these routes already own.

file: src/app/api/bookings/[id]/exception-requests/route.ts
lines: 293
reason: the view-only preview refusal has to run inside this handler,
  before its first side effect, because this route is outside requireAdmin
  and the proxy's stamped admin paths. A shared wrapper would move the
  session check these routes already own.

file: src/app/api/bookings/[id]/modify-dates/route.ts
lines: 397
reason: the view-only preview refusal has to run inside this handler,
  before its first side effect, because this route is outside requireAdmin
  and the proxy's stamped admin paths. A shared wrapper would move the
  session check these routes already own.

file: src/app/api/bookings/[id]/refund-request/route.ts
lines: 323
reason: the view-only preview refusal has to run inside this handler,
  before its first side effect, because this route is outside requireAdmin
  and the proxy's stamped admin paths. A shared wrapper would move the
  session check these routes already own.

file: src/app/api/members/[id]/photo/route.ts
lines: 562
reason: the view-only preview refusal has to run inside this handler,
  before its first side effect, because this route is outside requireAdmin
  and the proxy's stamped admin paths. A shared wrapper would move the
  session check these routes already own.

file: src/app/api/payments/charge-saved-method/route.ts
lines: 678
reason: the view-only preview refusal has to run inside this handler,
  before its first side effect, because this route is outside requireAdmin
  and the proxy's stamped admin paths. A shared wrapper would move the
  session check these routes already own.

file: src/app/api/payments/switch-to-internet-banking/route.ts
lines: 572
reason: the view-only preview refusal has to run inside this handler,
  before its first side effect, because this route is outside requireAdmin
  and the proxy's stamped admin paths. A shared wrapper would move the
  session check these routes already own.
