# Removed passages, #4990 wave 3 (`INV-ADDPAY`)

The old sentences of `docs/invariants/additional-payment-chasing.md` that lost content in this PR (rationale, history, measurements or rejected alternatives), for the lane to post on GitHub before the PR leaves draft (nothing here has been posted yet). Each passage is grouped under the issue its own sentence cites; a sentence citing several goes to the entry's deciding issue when that is one of them, else the first; a sentence citing none goes to the entry's deciding issue (`INV-ADDPAY-011` names none, so its uncited sentences go to the nearest issue their paragraph cites). Two uncited `INV-ADDPAY-017` passages, the evidence order and the rejected "flag every non-abs(net) note" option, go to #1427, the repair-pass sizing issue where that decision was made, not to the deciding issue #1356. Each item quotes the whole old sentence verbatim from `main` at a5d27f67e4 (line breaks joined), says whether the whole sentence left (**moved**) or only part of it (**trimmed**), and repeats the faithfulness-map note naming what left and why. The rule each entry keeps is in the file; [`alp-985-faithfulness-map.md`](alp-985-faithfulness-map.md) maps every sentence. Clauses only restated in other words, with nothing lost (the map marks them "kept in other words" or "restated"), are listed in the map, not here.

Suggested comment opening for each issue: "Removed from the `INV-ADDPAY` entries while compacting them under #4990 (wave 3, PR #5898). The rule each keeps is in `docs/invariants/additional-payment-chasing.md`; these passages are its rationale, history and measurements, kept here verbatim."

**Post first:** the #2674 section carries the per-route census. `docs/SECURITY-ATTACK-SURFACE.md` ("is recorded on #2674") and `INV-ADDPAY-030` ("The per-route census ... is on #2674 and #2700") become true only once it is posted.


## #1015


### From INV-ADDPAY-017

- (trimmed) When no stored evidence exists and the payment has captured money (by aggregate status or a captured transaction row), BOTH the missing-note queue and the missing-allocation queue become manual-review findings instead of auto-applying abs(net); auto-queueing abs(net) remains correct only for the no-captured-payment case, where the full delta is a pure bookkeeping correction (#1015).
  - What left, and why: Dropped "where the full delta is a pure bookkeeping correction": rationale.

## #1099


### From INV-ADDPAY-011

- (trimmed) Standard edit paths (batch modify, date change, guest add, single-guest removal, and the modify-quote preview) refuse such bookings rather than silently repricing every guest at season rates — the change is made by re-pricing or issuing a revised quote from the booking request.
  - What left, and why: Dropped "rather than silently repricing every guest at season rates": rationale.
- (trimmed) The one exception (#1099) is identity-only edits: guest name fixes never run the pricing engine — stored totals, per-guest prices, and night rows are echoed back unchanged on every booking, quoted or not — so they pass the block, and quoted bookings are additionally exempt from the paid-name lock (renaming placeholder students after the school has paid its invoice is the intended workflow).
  - What left, and why: Dropped "(renaming placeholder students after the school has paid its invoice is the intended workflow)": rationale. "additionally" became "also": wording only.

## #1255


### From INV-ADDPAY-009

- (trimmed) The booking's owning contact is an admin decision taken where the owner is first materialised — a capacity hold, or approval when no hold exists (#1255): the admin either creates a new non-login `NON_MEMBER`/`SCHOOL` contact or maps the request onto an existing non-login `NON_MEMBER`/`SCHOOL` contact, and mapping reuses that contact's Xero contact instead of spawning a duplicate.
  - What left, and why: Wording only. Dropped "instead of spawning a duplicate": rationale (reusing the Xero contact is the rule and stays).
- (trimmed) Because this is an admin re-mapping rather than a requester cancellation, the release suppresses the customer "booking cancelled" email (`cancelBooking`'s `suppressCustomerNotification` option — the detach/reconcile/audit still run), and it deliberately does **not** revoke the requester's quote response token: the link stays active, so the admin is warned to re-send a fresh quote after re-mapping.
  - What left, and why: Dropped "Because this is an admin re-mapping rather than a requester cancellation": rationale. "it deliberately": rationale. "the link stays active": kept in other words (the token is not revoked, and the admin is warned to re-send).
- (moved) A just-accepted booking is never cancelled and its payment links never revoked out from under the requester.
  - What left, and why: Kept in other words: now the end of the 409 sentence ("a just-accepted booking is never cancelled and its payment links never revoked"). Dropped "out from under the requester": rationale.

## #1347


### From INV-ADDPAY-017

- (trimmed) Operation evidence, object resolution, and blocking detection are all discriminated by the operation's queue-type hint: the immutable `queueType` COLUMN (#1347), then the payload's own name, then the correlation-key segment — decisive for the pre-column executed ledger, whose payloads were overwritten at dispatch before the column backfill copied them.
  - What left, and why: Dropped "decisive for the pre-column executed ledger, whose payloads were overwritten at dispatch before the column backfill copied them": history.

## #1350


### From INV-ADDPAY-023

- (moved) Before this gate the owner of a cancelled booking could open it, be offered "pay this extra", fetch a live client secret and complete the charge; the late-capture backstop (#1350) auto-refunded and alerted, but the member had still been charged for a booking that no longer existed.
  - What left, and why: History (the behaviour before the gate). Its live fact, that the #1350 late-capture backstop refunds a capture that still lands, is restored in this round in the sentence above.

### From INV-ADDPAY-037

- (trimmed) The writer, `recordAutomaticCancelledBookingRefundTask`, writes the row itself, already `DISMISSED`, whenever its `OPEN`-fenced close claims nothing, for both populations: a booking the club deleted, and one cancelled but still on file (#1350's refund fires on `Booking.status === "CANCELLED"`, not on `deletedAt`).
  - What left, and why: Dropped "(#1350's refund fires on `Booking.status === CANCELLED`, not on `deletedAt`)": a fact stated in `INV-ADDPAY-036` ("Since #1350 the Stripe webhook routes an additional payment captured on a `CANCELLED` booking ...").

## #1354


### From INV-ADDPAY-017

- (trimmed) The manual retry stack replays the operation's STORED amounts first (the #1354 queued-payload-first rule): the Xero idempotency key embeds the amounts, so replaying the enqueued values keeps the retry deduplicable against the original attempt, preserves a policy-limited credit-note settlement the modification row does not record, and lets the enqueue-time `queueType` distinguish an unapplied account-credit note from an invoice-applied one.
  - What left, and why: Dropped "the #1354 queued-payload-first rule" label (the #1354 citation stays) and "the Xero idempotency key embeds the amounts": rationale. Kept: stored amounts first, retry stays deduplicable, the policy-limited settlement is kept, and the enqueue-time `queueType` tells an unapplied account-credit note from an invoice-applied one (restored by the earlier review round).

## #1356


### From INV-ADDPAY-017

- (moved) Clamping the negative component would over-record income and Stripe-bank receipts by the dropped reduction and break bank reconciliation.
  - What left, and why: Rationale. The rule is the new sentence "The negative component is never clamped."
- (trimmed) An account-credit-note op beside the invoice-applied note (same entityType/operationType) therefore never sizes, resolves as, blocks, or pollutes the mismatch evidence of the invoice-applied note — in the worst case that confusion allocated the member's UNAPPLIED account-credit note against the already-paid primary invoice (double-refund exposure).
  - What left, and why: Dropped "in the worst case that confusion allocated the member's UNAPPLIED account-credit note against the already-paid primary invoice (double-refund exposure)": rationale.
- (trimmed) A net-negative modification positively settled by an account credit note (link role or executed op hint) is complete as-is: it has no invoice-applied note to repair and produces no finding.
  - What left, and why: Dropped "it has no invoice-applied note to repair": rationale.
- (trimmed) Only fully-legacy rows fall back to the signed modification record — a rebuilt supplementary invoice keeps its reduction and a rebuilt credit note refunds the absolute net, never the absolute price component alone (which would over-credit by the fee).
  - What left, and why: Dropped "(which would over-credit by the fee)": rationale.

## #1377


### From INV-ADDPAY-011

- (trimmed) The held owner is re-validated at officer approval's conversion: if a previously mapped contact is no longer a valid non-login contact by then (login enabled, archived, deactivated, role changed), the approval still succeeds — a fresh non-login contact is substituted and both a durable admin-attention audit row (`booking_request.owner_substituted`) and an active `admin-owner-substitution` admin email alert (gated by the `adminXeroSyncError` preference, F20 residual #2 / #1377) are raised post-commit so the substituted Xero contact can be reconciled.
  - What left, and why: Same rule. Dropped "F20 residual #2": history (cites #1377, kept). Dropped "so the substituted Xero contact can be reconciled": rationale. "previously", "by then": wording only.

## #1427


### From INV-ADDPAY-017

- (trimmed) On the credit-note side the repair pass sizes by STORED evidence (#1427): abs(net) is only an upper bound, because the primary path caps the credit at the policy-limited settlement the modification row cannot reconstruct.
  - What left, and why: Dropped "because the primary path caps the credit at the policy-limited settlement the modification row cannot reconstruct": rationale.
- (trimmed) Queue actions and the amount-evidence expectation prefer the resolved note's own enqueue payload (then oldest-first — the first enqueue is the primary-path settlement decision; CANCELLED attempts rank last), and replaying that amount rebuilds the identical amount-embedding correlation key, so the local outbox dedup holds and a recent attempt that already reached Xero dedups within Xero's idempotency window — then link metadata, then executed note totals, then (last resort) a bare legacy payload.
  - What left, and why: Dropped "the first enqueue is the primary-path settlement decision": rationale. The order (enqueue payload, oldest-first, CANCELLED last, then link metadata, executed totals, legacy payload) and the dedup consequence are kept.
- (trimmed) A stored amount outside (0, abs(net)] is ignored as inconsistent, so an over-sized note still flags against abs(net); the deliberate limit of evidence-first is that a wrongly-enqueued amount INSIDE the range reads as the app's recorded decision and reports clean — the alternative (flagging every non-abs(net) note) drowned real drift in a false positive on every policy-tiered booking.
  - What left, and why: Dropped "the deliberate limit of evidence-first is that": wording (the limit itself is kept). Dropped "the alternative (flagging every non-abs(net) note) drowned real drift in a false positive on every policy-tiered booking": rejected alternative (rationale).

## #2674


### From INV-ADDPAY-030

- (trimmed) Deletion is not an orthogonal "archived" flag layered over any status, which is what the schema shape alone would suggest.
  - What left, and why: Dropped "which is what the schema shape alone would suggest": rationale.
- (moved) A sweep of all 27 exported methods under `src/app/api/bookings/[id]/**` (#2674) found, **before** the guards added by that issue: **4** consulting `deletedAt` directly (`additional-payment-secret` GET, `requested-room/options` GET, `send-guest-payment-link` POST, `[id]` DELETE); **17** methods refusing a deleted booking only via some other guard; **4** genuinely reaching a write (`confirm-modification-payment` POST, `guests/[guestId]/consent` POST, `exception-requests/[requestId]` PATCH, `refund-request` POST); and **2** read-only GETs that check nothing and will serve a deleted booking's data to its own owner (`change-requests`, `refund-request`). 4 + 17 + 4 + 2 = 27.
  - What left, and why: Measurement (the #2674 census). To be posted on #2674.
- (moved) **After** the guards — `arrival-time` PUT and DELETE, `refund-request` POST, and the `booking: { deletedAt: null }` relation filter inside `cancelModificationExceptionRequest` — the split is **8** direct, **15** incidental, **2** still reaching a write, and the same **2** unguarded reads.
  - What left, and why: Measurement (the census after #2674's guards). To be posted on #2674.
- (moved) **The first and third categories are both "consults `deletedAt`", and they are split on what the route then DOES**, so the partition stays disjoint and still sums to 27.
  - What left, and why: Measurement (how the census partitions).
- (moved) Counting "routes that consult `deletedAt`" gives **12**, not 11, and a reader who adds the categories expecting that number will think one is missing.
  - What left, and why: Measurement.
- (trimmed) The distinction is the point: consulting the column is not the same act as refusing on it, which is the same lesson `INV-ADDPAY-031` records about `send-guest-payment-link`.
  - What left, and why: Same meaning; "The distinction is the point" is rationale. The kept sentence now names `confirm-modification-payment` POST as the route that consults and writes anyway.
- (moved) Two earlier revisions of this paragraph were wrong, and both errors are worth naming because each would have sent someone to the wrong place.
  - What left, and why: History (earlier wrong revisions).
- (moved) The first said 15 rather than 17 incidental and omitted the reads entirely, so its figures summed to 23 and four methods went unaccounted for.
  - What left, and why: History.
- (moved) The second counted `cancel-preview` GET among the unguarded reads: it is not one.
  - What left, and why: History.
- (moved) That route rejects any status outside `PENDING`/`PAYMENT_PENDING`/`CONFIRMED`/`PAID` with a `400` before it builds any payload, and by the first clause of this invariant a soft-deleted booking is always `CANCELLED` — so it refuses every deleted booking, unconditionally, and returns no booking data.
  - What left, and why: Measurement detail on `cancel-preview` GET. Its refusal follows from the kept rule that a soft-deleted booking is always `CANCELLED` and the kept rule about incidental refusal.
- (moved) It is an incidental refusal, which is exactly the category this invariant exists to distinguish from a real check.
  - What left, and why: Rationale.

## #2700


### From INV-ADDPAY-030

- (moved) **After #2700 the split is 11 / 15 / 1 / 0 = 27**, re-measured by enumerating all 27 methods rather than by adjusting the arithmetic. #2700 closed the consent write and both reads, so: **11** consult `deletedAt` directly **and refuse** (the 8 above, plus `guests/[guestId]/consent` POST through `member-guest-consent-service.ts`, plus `change-requests` GET and `refund-request` GET); **15** refuse only incidentally, unchanged, because #2700 touched none of them; **1** consults `deletedAt` directly and **deliberately writes anyway** (`confirm-modification-payment` POST — see `INV-ADDPAY-036`); and **0** unguarded reads remain.
  - What left, and why: Measurement (the census after #2700). To be posted on #2700. The one route that consults `deletedAt` and writes anyway is named in the kept sentence about consulting versus refusing.

### From INV-ADDPAY-034

- (moved) The delegate learns nothing new: the consent POST already tells them this sentence (`INV-ADDPAY-035`).
  - What left, and why: Rationale.
- (moved) Disclosing that a record existed and is gone is normally an oracle.
  - What left, and why: Rationale.
- (moved) Disclosure to somebody already entitled to the record is not an oracle.
  - What left, and why: Rationale.
- (moved) **Why say anything at all.
  - What left, and why: Rationale.
- (moved) "Booking not found" is a dead end that reads as a fault; "cancelled or removed" is an explanation the reader can act on, which is what the owner asked for somebody arriving from an old club email.
  - What left, and why: Rationale (the #5266 owner decision is cited by the kept sentence).
- (moved) **What the sentence must NOT carry, and both exclusions are load-bearing:**
  - What left, and why: Kept in other words: "**The sentence never carries who deleted the booking, nor the booking owner's name.**" Dropped "both exclusions are load-bearing": rationale.
- (moved) The guest does not need it, the system cannot always assert it accurately, and naming an actor invites the reader to wonder whether somebody made a mistake.
  - What left, and why: Rationale.
- (moved) That would leak a member's identity on a booking the club has deleted.
  - What left, and why: Rationale.
- (moved) "Contact the club" costs the reader nothing.
  - What left, and why: Rationale.
- (moved) **The status stays 404, not 410.** 404 is what `INV-ADDPAY-031` already fixed across this route folder and what every existing client treats as "gone"; the decision changed the BODY, not the status.
  - What left, and why: "The status stays 404, not 410" kept (joined to the next sentence). Dropped "404 is what `INV-ADDPAY-031` already fixed across this route folder and what every existing client treats as gone; the decision changed the BODY, not the status": rationale.
- (moved) That is not drift: both sit after the same 403, so the one person who can see either learns the same fact from both.
  - What left, and why: "both sit after the same 403" kept in the sentence above. "That is not drift ... learns the same fact from both": rationale.
- (trimmed) Pinned by "answers a DIFFERENT body from the POST on the very same deleted booking" in `src/app/api/bookings/[id]/refund-request/__tests__/route-deleted-booking.test.ts`, so a later reader who notices the difference finds it asserted rather than accidental.
  - What left, and why: Dropped "so a later reader who notices the difference finds it asserted rather than accidental": rationale. The test path is shortened to its folder-relative name.

### From INV-ADDPAY-035

- (moved) Both arms needed closing, and the APPROVE arm was the more direct of the two: it took its claim having read neither `status` nor `deletedAt`, because the booking was loaded only to pick a lodge lock.
  - What left, and why: History (the APPROVE arm's defect before #2700).
- (moved) The DECLINE arm additionally recorded a BLOCKED response outside the transaction it rolls back — the refusal now lands before that transaction is opened, so that path is unreachable too.
  - What left, and why: History; its live fact is kept as the new sentence "The refusal lands before the DECLINE arm's transaction is opened, so no BLOCKED response is recorded either."
- (trimmed) **The guard cannot live in the route, and that is not a style preference.
  - What left, and why: Dropped "and that is not a style preference": rationale.
- (trimmed) A check there would hand somebody holding a guessed pair of ids a 404-versus-403 oracle, which is exactly what `INV-ADDPAY-031`'s ordering half forbids and exactly the defect `send-guest-payment-link` had.
  - What left, and why: Dropped "exactly the defect `send-guest-payment-link` had": history.

### From INV-ADDPAY-036

- (moved) The owner rejected both of the alternatives: recording it silently leaves a ledger row against a ghost booking with nobody told, and refusing it leaves the club holding a member's money with no record of it at all.
  - What left, and why: Rejected alternatives (rationale). To be posted on #2700.
- (moved) Stripe has already captured by the time it is called; a 404 would leave a captured payment with no ledger row, which is worse than a ledger row against a deleted booking.
  - What left, and why: Kept: "Stripe has already captured by the time it is called." Dropped "a 404 would leave a captured payment with no ledger row, which is worse than a ledger row against a deleted booking": rationale.
- (trimmed) It is the one method on this prefix that consults `deletedAt` and deliberately writes anyway, which is why the `INV-ADDPAY-030` census counts it separately from the eleven that refuse.
  - What left, and why: Dropped "which is why the `INV-ADDPAY-030` census counts it separately from the eleven that refuse": measurement (the census, to be posted on #2674 and #2700). The cross-reference to `INV-ADDPAY-030` stays.
- (moved) The handler's opening read happens before `getPaymentIntent` — a live Stripe round trip — so deciding from it covers only the ordering where the booking was already deleted when the handler looked.
  - What left, and why: Kept in other words: "The opening read precedes the live `getPaymentIntent` round trip". Dropped "deciding from it covers only the ordering where the booking was already deleted": rationale.
- (moved) In the other ordering the DELETE commits while the handler is talking to Stripe, and deciding from the stale value recorded the capture and raised nothing: the exact state this rule says cannot occur.
  - What left, and why: History (what the stale read did before the fix).
- (trimmed) The flag is therefore re-read immediately before the decision, and **either** read seeing a deletion is enough — nothing in the tree un-deletes a booking (one writer of `deletedAt`, no restore path), so the two reads can only disagree in one direction.
  - What left, and why: Dropped "nothing in the tree un-deletes a booking" and "so the two reads can only disagree in one direction": rationale; the fact is kept as "(one writer of `deletedAt`, no restore path)".
- (trimmed) `status: OPEN` is written explicitly rather than inherited from the schema default, so the property is the code's and provable without a database.
  - What left, and why: Dropped "so the property is the code's and provable without a database": rationale.
- (moved) The close described below only catches a webhook that arrives after the task exists; a webhook that completes entirely inside the confirm route's own Stripe round trip leaves nothing to close, and the route then writes `SUCCEEDED` back over the `REFUNDED` status and would raise a task for money Stripe has already returned — one an operator cannot even complete, because `applyLocalRefundAllocation` throws "Refund amount exceeds captured payments".
  - What left, and why: Live behaviour kept in other words: the webhook completing inside the route's Stripe round trip is the "Interleaved" bullet, and the route writing `SUCCEEDED` back over `REFUNDED` is "`markPaymentIntentTransactionSucceeded` overwrites the status but never the refunded total". Dropped "one an operator cannot even complete, because `applyLocalRefundAllocation` throws": rationale.
- (trimmed) That field, not `status`, is what decides it: `markPaymentIntentTransactionSucceeded` overwrites the status but never the refunded total, so on this interleaving the status is the field that is lying.
  - What left, and why: Dropped "so on this interleaving the status is the field that is lying": rationale (the fact is the kept clause about the status being overwritten).
- (trimmed) `softDeleteCancelledBooking` cancels the booking's in-flight PaymentIntents — both the base and the modification one — **after** the transaction commits, so no Stripe round trip happens while the global lock is held and no provider timeout can roll back a deletion the admin was told nothing about.
  - What left, and why: Dropped "and no provider timeout can roll back a deletion the admin was told nothing about": rationale.
- (trimmed) It never throws, and it marks the local transaction FAILED **only** when Stripe confirms the cancel; on `canceled: false` the intent reached a terminal state on its own, possibly `succeeded`, and writing FAILED there would be a lie the confirm endpoint would immediately overwrite.
  - What left, and why: "reached a terminal state on its own, possibly `succeeded`" kept as "may have succeeded". Dropped "writing FAILED there would be a lie the confirm endpoint would immediately overwrite": rationale.
- (moved) A cancellation that FAILS is **audited**, not only logged (`booking.delete.payment_intent_cancel.failed`, `outcome: "failure"`, category `payment`): the swallow is right, but the one outcome somebody has to act on — the window did not close — must not be visible only in the server log, and the soft-delete's own audit entry is written inside the transaction before Stripe is called, so it cannot carry it.
  - What left, and why: Kept: the failure is audited, with its action, outcome and category. Dropped "the swallow is right, but ... so it cannot carry it": rationale.
- (moved) **No automatic refund from this path**, deliberately: it is a money movement triggered by a race, and if the DELETION was itself the mistake, refunding automatically compounds it rather than surfacing it.
  - What left, and why: Kept: "No automatic refund from this path." Dropped "deliberately: it is a money movement triggered by a race, and if the DELETION was itself the mistake, refunding automatically compounds it": rationale.
- (moved) `DISMISSED`, never `COMPLETED`: in `manual-refund-task-resolution.ts` COMPLETED means an operator handed the money back by hand and is what writes the local refund allocation, so COMPLETED here would be untrue AND would write a second allocation for one refund.
  - What left, and why: Kept in the "Confirm endpoint first" bullet. Dropped "so COMPLETED here would be untrue AND would write a second allocation for one refund": rationale.
- (moved) `completedByMemberId` stays null because no member did it.
  - What left, and why: Kept: "`completedByMemberId` stays null." Dropped "because no member did it": rationale.
- (moved) The route's already-captured early return does not fire (it read the status before the refund) and the close found no task (it ran before the raise), so neither of the two guards above applies.
  - What left, and why: Kept in other words: "so neither guard above fires". The parenthesised reasons are rationale.
- (trimmed) Closing a task whose subject is already resolved moves no money, so it does not contradict the no-automatic-refund rule; the refund it records is #1350's established behaviour and is not introduced by #2700.
  - What left, and why: Dropped "the refund it records is #1350's established behaviour and is not introduced by #2700": history.
- (moved) The task earns its place in the orderings where the webhook does not arrive, is disabled, or fails — which is precisely when the club would otherwise be holding money with nobody told.
  - What left, and why: Rationale.

## #2750


### From INV-ADDPAY-037

- (moved) **Already `DISMISSED`, never `OPEN`** (there is no work, and completing such a task throws from `applyLocalRefundAllocation`) **and never `COMPLETED`** (a second refund allocation for one refund).
  - What left, and why: Kept: "Already `DISMISSED`, never `OPEN` and never `COMPLETED`." Dropped the two parentheses ("there is no work, and completing such a task throws from `applyLocalRefundAllocation`"; "a second refund allocation for one refund"): rationale.
- (trimmed) The key is `bookingId + paymentId + reason`, and every lookup matches all four sentences, both populations included (`automaticCancelledBookingRefundTaskReasons`), because a booking can be deleted between two deliveries of one capture.
  - What left, and why: Dropped "because a booking can be deleted between two deliveries of one capture": rationale (the redelivery ordering is kept in the "exactly one row" sentence).
- (trimmed) **Under `pg_advisory_xact_lock(1)`**, because close-or-create is a find-then-write: the same canonical global key the raise and `booking-cancel.ts` take when they create a `ManualRefundTask`, and nothing else, held across an `updateMany`, a `findFirst` and at most one `create`.
  - What left, and why: Dropped "because close-or-create is a find-then-write": rationale.
- (trimmed) No row carries a **View booking** link (a deleted booking's page is Full-Admin-only, a cancelled one's needs `bookings:view`, the card needs `finance:view`); identifiers are printed as text, and **widening who may open a deleted booking is not an acceptable fix** without its own owner decision.
  - What left, and why: Dropped "(a deleted booking's page is Full-Admin-only, a cancelled one's needs `bookings:view`, the card needs `finance:view`)": rationale (the permissions are defined where those pages are gated).
- (moved) It requires **both** the automatic close's note prefix **and** `completedByMemberId: null`, neither redundant: `ManualRefundTask.completedBy` is `onDelete: SetNull`, so the null check alone would admit a deleted member's hand dismissal, and the note alone a future writer of that note with an actor.
  - What left, and why: Kept: "It requires both ... neither redundant." Dropped "`ManualRefundTask.completedBy` is `onDelete: SetNull`, so the null check alone would admit a deleted member's hand dismissal, and the note alone a future writer of that note with an actor": rationale.
- (moved) There is no decision left, and "Mark paid back" would write a second refund allocation.
  - What left, and why: Rationale (the "No controls" rule is kept).
- (moved) Visibility was added instead, because the money returning is the safe direction when nobody is watching.
  - What left, and why: Rationale.

## #2760


### From INV-ADDPAY-038

- (moved) Both populations, because #2760 widened what fires it, and they need different follow-up: a deleted booking may have been deleted by mistake, in which case remaking it means charging the member again, while a merely cancelled one is normally the expected outcome and needs nothing.
  - What left, and why: Rationale.

## #2761


### From INV-ADDPAY-038

- (moved) **IT NAMES WHICH PAYMENT, NOT ONLY WHICH POPULATION, AND THAT IS NOT COSMETIC.** #2761's copy hard-coded "a booking-change payment" and "the supplementary Xero invoice for the change was not released".
  - What left, and why: Kept as "**It names which payment, not only which population.**" Dropped "AND THAT IS NOT COSMETIC" and #2761's hard-coded copy: history.
- (moved) Reusing the mail unchanged would therefore have been the very defect #2761 was filed about — a notice that misdescribes the event — arriving through the back door.
  - What left, and why: Rationale.
- (moved) `INV-ADDPAY-037` put the durable record on a screen; nothing pulled an operator to that screen, and the one thing that fired at the moment it happened was weaker than it looked.
  - What left, and why: History.
- (moved) It went out as `sendAdminPaymentFailureAlert`: subject "Payment Failed", gated on the per-member `adminPaymentFailure` preference, with a recipient set that could be empty.
  - What left, and why: History.
- (moved) Nothing failed on either path — a payment was captured after the booking had gone and the money went straight back — so the subject misdescribed the event, which is how it got triaged as noise.
  - What left, and why: History.
- (moved) `{{bookingStateLabel}}` and `{{refundOutcomeNote}}` are both REQUIRED tokens: an override that drops either leaves an operator unable to tell the two cases apart.
  - What left, and why: Kept: both tokens are REQUIRED. Dropped "an override that drops either leaves an operator unable to tell the two cases apart": rationale.
- (moved) Same reasoning as `admin-booking-request-hold-cancelled` and `admin-split-settlement-cancelled`.
  - What left, and why: Rationale.
- (trimmed) The template is in `LOCKED_DELIVERY_TEMPLATE_NAMES`, so `/admin/notification-delivery-policies` refuses to change its mode; and it ships through `sendUnmuteableAdminAlert`, which reads no per-member notification preference and does not consult the club-wide policy row at all (the lock is enforced on write, not on read, so reading it would leave one more way to silence an automatic money movement — the fail-closed withhold alert in `email/core.ts` takes the same direct route).
  - What left, and why: Dropped the parenthesis ("the lock is enforced on write, not on read ... the fail-closed withhold alert in `email/core.ts` takes the same direct route"): rationale.
- (moved) That is who the club made responsible, not a mute.
  - What left, and why: Rationale.
- (moved) It reads `EmailMessageSetting.supportEmail` through `loadEmailMessageSettings` — the same DB-first resolution every other outbound mail uses, so it is whatever an admin typed into `/admin/email-messages`, and `config/club.json`'s address when nothing is stored.
  - What left, and why: Kept in the sentence above (`EmailMessageSetting.supportEmail` through `loadEmailMessageSettings`, stored setting first, then `config/club.json`). Dropped "the same DB-first resolution every other outbound mail uses": rationale.
- (moved) It is deliberately **not** `CLUB_SUPPORT_EMAIL`: that constant is `SAFE_DEFAULT_CONFIG.supportEmail`, the frozen unconfigured-club literal `support@example.org`, which SES accepts and bounces asynchronously — `sendEmail` would report `sent`, the undeliverable escalation would never fire, the `EmailLog` row would say SENT, and the alert would vanish in exactly the state the fallback exists for (while feeding hard bounces into the club's sender reputation).
  - What left, and why: Kept in the sentence above ("never `CLUB_SUPPORT_EMAIL` ... the unconfigured-club literal, which bounces after reporting `sent`"). Dropped the literal address and the chain of consequences: rationale.
- (moved) A recipient that cannot receive mail is a silently empty recipient set with an extra step.
  - What left, and why: Rationale.
- (trimmed) **A declared widening, not an accident:** step 2 resolves `support: edit`, a different area from the one that owns the alert.
  - What left, and why: Dropped "a different area from the one that owns the alert": rationale.
- (moved) That is accepted deliberately: reaching somebody in a degraded state beats reaching nobody, the step is logged, and the club chose the role set.
  - What left, and why: Kept: "That is accepted deliberately". Dropped the reasons: rationale.
- (moved) It is recorded here and in `docs/guides/notification-recipients.md` so it is a decision on the record rather than a surprise.
  - What left, and why: Kept: "recorded in `docs/guides/notification-recipients.md`". Dropped "so it is a decision on the record rather than a surprise": rationale.
- (moved) Narrowing the fallback body instead — naming no member and no amount — stays available if a club objects.
  - What left, and why: Rejected alternative (rationale).
- (trimmed) `AdminPendingCounts` and the count fixtures are untouched by design, and the digest keeps its explicit template allowlist — so these events no longer land in its "Payment Failures" count (nothing failed).
  - What left, and why: Dropped "(nothing failed)": rationale.
- (trimmed) The webhook still sends it fire-and-forget with a `.catch` that only logs, because webhooks stay non-blocking and the durable record is the row plus the audit entry.
  - What left, and why: Dropped "because webhooks stay non-blocking": rationale.

## #2773


### From INV-ADDPAY-037

- (trimmed) The epilogue sends one of three: the auto-refund alert, which the change-payment handler has always sent, naming the member, the stay, the amount, the payment intent, that the capture was auto-refunded and that the supplementary Xero invoice was not released, and which since #2773 the primary handler sends in place of the generic muteable mail; the withheld-refund alert when `INV-ADDPAY-039`'s fence fires, which returns before the ordinary path; or the possible-double-payment alert when a hand-completion is found after the refund.
  - What left, and why: Dropped "which the change-payment handler has always sent": history.

### From INV-ADDPAY-038

- (trimmed) Same scope as `INV-ADDPAY-037` and for the same reason: **both** late-capture handlers send this mail since #2773, and the muteable generic `sendAdminPaymentFailureAlert` the primary handler used to send — switchable off per admin in Notification Recipients and club-wide in Delivery Rules, for an automatic money movement — is gone from that path.
  - What left, and why: Dropped "and for the same reason", "since #2773" and "the primary handler used to send, switchable off per admin in Notification Recipients and club-wide in Delivery Rules, for an automatic money movement": history and rationale.
- (moved) The primary handler kept sending exactly that mail until #2773.
  - What left, and why: History.

## #2774


### From INV-ADDPAY-039

- (trimmed) `resolveManualRefundTask` writes `applyLocalRefundAllocation` on, and only on, the `COMPLETED` resolution, so a `COMPLETED` row means the club has already paid the member out of its own funds, and Stripe's refund on top is a **second payment for one capture**.
  - What left, and why: Dropped "a `COMPLETED` row means the club has already paid the member out of its own funds": rationale (the allocation write is the kept fact).
- (trimmed) It withholds a **second copy** of a refund the member has already had; nothing the member is owed is held back, and the amount, timing and decision of every refund that still happens are untouched.
  - What left, and why: Dropped "It withholds a second copy of a refund the member has already had": rationale.
- (trimmed) The fence matches only rows carrying one of this payment intent's four `reason` sentences, so `booking-cancel.ts`'s own task on the same booking and payment (the cancellation policy's share of a CASH-settled booking's original payment) cannot refuse a late capture's refund.
  - What left, and why: Dropped "(the cancellation policy's share of a CASH-settled booking's original payment)": rationale.
- (trimmed) The fence sits BEFORE the refund, because afterwards no check can help, and AFTER the capture is recorded, so withholding the refund never loses the record that Stripe holds the money.
  - What left, and why: Dropped "because afterwards no check can help" and "so withholding the refund never loses the record that Stripe holds the money": rationale.
- (trimmed) The fenced path writes `booking.payment.late_capture_refund_withheld` (`severity: "critical"`, `outcome: "blocked"`: a guard refused an action), carrying the capture's amount, the hand-back task's id and amount, who completed it and when, and `refundSent: false` in the row.
  - What left, and why: Dropped "a guard refused an action": rationale.
- (trimmed) It must NOT write `booking.payment.refunded_after_cancellation`, the permanent record of an automatic refund named by the finance card and `docs/guides/payments.md`.
  - What left, and why: Dropped "named by the finance card and `docs/guides/payments.md`": rationale.
- (trimmed) The alert is `admin-late-capture-hand-back-conflict`, its own registry entry and template with two subjects — "Automatic refund withheld — already paid back by hand" and "Payment may have been refunded TWICE — reconcile" — and NOT a flag on `admin-late-capture-auto-refund`, whose body asserts the money went back.
  - What left, and why: Dropped "whose body asserts the money went back": rationale.
- (trimmed) **The direction survives an admin's subject override**, which replaces the computed subject whole: it rides as the `{{handBackConflictLabel}}` token, and saved copy is refused if it **drops** that token (`REQUIRED_SUBJECT_TEMPLATE_TOKENS`) **or states a direction beside it** (`FORBIDDEN_SUBJECT_PHRASES`, derived from the sender's own two labels).
  - What left, and why: Dropped "which replaces the computed subject whole": rationale.

## #3340


### From INV-ADDPAY-023

- (moved) Enforcement is not cosmetic — cancellation marks the additional intent `FAILED` without zeroing the amount, and the booking cancel asks Stripe to cancel only an intent that was still *outstanding*, so an intent that had already failed (a declined card) stays confirmable at Stripe.
  - What left, and why: Fact restored in this round: now the sentence "Cancellation marks the additional intent `FAILED` without zeroing the amount, and a booking cancel cancels at Stripe only an outstanding intent, so a declined one stays confirmable at Stripe; this gate stops the app offering or completing it, and a capture that still lands is refunded by the late-capture backstop (#1350)." Dropped "Enforcement is not cosmetic": rationale.
- (moved) Until #3340 the cancellation was only *enqueued* for the five-minute recovery cron, so the retired intent stayed confirmable — measured at 4 minutes 5 seconds in the live case, and a member's card confirm landed inside it.
  - What left, and why: History and measurement (4 minutes 5 seconds in the live case).
- (moved) The same shape as a cancelled booking, and the same harm: a member charged against an obligation the club had already withdrawn.
  - What left, and why: Rationale.
- (moved) And `<Elements>` is keyed on the client secret, because Stripe treats `options.clientSecret` as immutable after mount — without the key a changed secret rebinds nothing and the mounted form goes on confirming the intent it was born with.
  - What left, and why: Kept: "And `<Elements>` is keyed on the client secret." Dropped "because Stripe treats `options.clientSecret` as immutable after mount; without the key a changed secret rebinds nothing and the mounted form goes on confirming the intent it was born with": rationale.
- (moved) The immediate attempt cannot run when the recovery row is not claimable — most often because a FIRST cancel attempt failed and left it in a five-minute backoff, which is the window the live incident was measured in.
  - What left, and why: "The immediate attempt cannot run when the recovery row is not claimable" kept as "When the recovery row is not claimable". Dropped "most often because a FIRST cancel attempt failed and left it in a five-minute backoff, which is the window the live incident was measured in": a fact about live behaviour (the first-cancel backoff) plus a measurement; moved to #3340. The rule (the intent stays confirmable until the cron reaches it, and a capture is refunded, not prevented) is kept.
- (trimmed) Every declined immediate attempt is logged with the intent it left live, so such a charge can be explained, not investigated from scratch.
  - What left, and why: Dropped "so such a charge can be explained, not investigated from scratch": rationale.
- (moved) Before #3340 Stripe's receipt was the entire notice ([INV-PAY-047]).
  - What left, and why: History.

## #3415


### From INV-ADDPAY-011

- (trimmed) In the SAME transaction as the `DECLINED` claim, the decline retires any outstanding `SENT` quote (`SENT` -> `SUPERSEDED`; `SUPERSEDED` = admin retired it, distinct from a requester-cancel `CANCELLED`).
  - What left, and why: Dropped "`SUPERSEDED` = admin retired it": rationale (the state machine defines the status). "distinct from a requester-cancel" kept as "never the requester-cancel `CANCELLED`".
- (trimmed) Because `loadSentQuoteByToken` requires `status === SENT`, that retirement alone `409`s all four requester quote actions (accept / modify / query / cancel) on a still-live link, and the pre-expiry reminder cron (which selects only `SENT` quotes) skips the declined request instead of nudging it.
  - What left, and why: Dropped "instead of nudging": rationale. Rest wording only.
- (trimmed) As defence-in-depth against a request finalised between a requester POST's token load and its write, acceptance and the modify/query re-status each claim the exact `SENT` quote and `QUOTE_SENT` request under the global lock (#3415): a late accept or modify/query `409`s (no new booking, Payment, or PaymentLink; no resurrection to `MODIFICATION_REQUESTED`/`QUERY_PENDING`).
  - What left, and why: Dropped "As defence-in-depth against a request finalised between a requester POST's token load and its write": rationale (cites #3415, which the entry keeps). The claim under the global lock and its 409s are kept.
