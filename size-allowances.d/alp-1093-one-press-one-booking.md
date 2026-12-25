# Size allowances for ALP-1093 (one press of a create button makes one booking)

The lookup, the answers and the route's outer layer are in their own modules
(`booking-create-attempt.ts`, `booking-create-replay.ts`), and the route's
request schema moved out to `booking-create-request-schema.ts`. What is left in
each file below is only the calls that must sit there.

file: src/lib/booking-create.ts
lines: 2047
reason: each of the three create transactions must look for the first press
  straight after taking the lodge lock and record it after its own
  `booking.create`; those six calls cannot run anywhere but inside them.

function: src/lib/booking-create.ts#createDraftBooking
lines: 326
reason: its look under the lock, with the comment saying why it comes before
  every other check, and its record of the press.

function: src/lib/booking-create.ts#createConfirmedBooking
lines: 1107
reason: the same two calls, inside its transaction.

function: src/lib/booking-create.ts#createWaitlistedBooking
lines: 349
reason: the same two calls, inside its transaction, with the comment saying why
  the record waits for the promo rows.

function: src/app/api/bookings/route.ts#POST
lines: 1613
reason: the look before the first refusal needs the signed-in caller, the
  on-behalf decision and the parsed body, which exist only at that point; each
  of the three catch blocks must let a repeated press through first. The file
  itself shrank by moving its schema out.

file: src/app/(authenticated)/book/page.tsx
lines: 656
reason: one value passed from the wizard hook to the error box that offers the
  earlier booking, named in the page's existing destructuring and two props.

function: src/app/(authenticated)/book/page.tsx#BookPage
lines: 629
reason: the same three lines, which sit in the component.
