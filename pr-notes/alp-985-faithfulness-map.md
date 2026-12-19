# Faithfulness map, #4990 wave 3 (`INV-ADDPAY`)

Every sentence of the eleven entries as they stood on `main` before this PR (a5d27f67e4), in order, with where its meaning is now in `docs/invariants/additional-payment-chasing.md`. Reworded rows show the change inline: ~~struck~~ words left and [+bracketed+] words arrived. The note names each removed clause and marks it **rationale**, **history**, **measurement** or **fact restored in this round** (the lane's fix list 1, after the independent faithfulness review at ed9ce685f0). Sentences new in the entry are listed after each table. Rule text that left an entry is quoted in full in [`alp-985-removed-passages.md`](alp-985-removed-passages.md), grouped by the issue it cites.


## INV-ADDPAY-009

10 sentences before, 10 after; 5 unchanged word for word.

| # | Old sentence | Now |
| --- | --- | --- |
| 1 | A public/school request booking keeps the held booking's immutable concrete lodge despite a null request lodge selector and a later default change. | Unchanged. |
| 2 | Held generic and school conversions lock that lodge, re-read request and booking, and reject explicit lodge mismatches before mutation. | Unchanged. |
| 3 | The booking keeps its officer-negotiated price, flat-split across guest rows; the quote's per-tier rates are not persisted on the booking. | Unchanged. |
| 4 | For accepted SCHOOL quotes containing pending adults, naming and approval instead preserve proven accepted per-person totals (#3794). | Unchanged. |
| 5 | Before school arrival, the contact confirms who is attending (#1101): a tokenized public page (hash-stored, rotated per reminder email) applies identity-only name updates through the same price-preserving machinery as quoted-booking edits, and the explicit confirmation is stored on the booking request. | Unchanged. |
| 6 | The booking's owning contact is an admin decision taken where the owner is first materialised — a capacity hold, or approval when no hold exists (#1255): ~~the admin either creates~~ a new non-login `NON_MEMBER`/`SCHOOL` ~~contact~~ [+contact,+] or ~~maps the request~~ [+a mapping+] onto an existing non-login `NON_MEMBER`/`SCHOOL` contact, ~~and mapping~~ [+which+] reuses that contact's Xero ~~contact instead of spawning a duplicate.~~ [+contact.+] | Wording only. Dropped "instead of spawning a duplicate": rationale (reusing the Xero contact is the rule and stays). |
| 7 | A ~~booking request is never mapped onto a `canLogin:true` member, a~~ held request's owner stays fixed until the hold is ~~released (an~~ [+released: an+] admin **Release hold** ~~action~~ cancels the `AWAITING_REVIEW` held booking through the shared cancel path, freeing the beds and re-enabling the contact ~~choice).~~ [+choice.+] | First clause kept verbatim as its own new sentence. Rest is wording only. |
| 8 | ~~Because this is an admin re-mapping rather than a requester cancellation, the~~ [+The+] release suppresses the customer "booking cancelled" email (`cancelBooking`'s `suppressCustomerNotification` ~~option~~ — the detach/reconcile/audit still ~~run),~~ [+run)+] and ~~it deliberately~~ does **not** revoke the requester's quote response ~~token: the link stays active,~~ [+token,+] so the admin is warned to re-send a fresh quote after re-mapping. | Dropped "Because this is an admin re-mapping rather than a requester cancellation": rationale. "it deliberately": rationale. "the link stays active": kept in other words (the token is not revoked, and the admin is warned to re-send). |
| 9 | Releasing a hold (and declining a held request) refuses with HTTP 409 if acceptance won the race, including an `ACCEPTED` request whose held booking remains `AWAITING_REVIEW`, or if the hold already converted (`cancelBooking`'s `requireRequestHold` guard, ~~#1406).~~ [+#1406): a just-accepted booking is never cancelled and its payment links never revoked.+] | Unchanged rule; the next old sentence is folded onto its end. |
| 10 | A just-accepted booking is never cancelled and its payment links never revoked out from under the requester. | Kept in other words: now the end of the 409 sentence ("a just-accepted booking is never cancelled and its payment links never revoked"). Dropped "out from under the requester": rationale. |

New sentences (each carries meaning listed above, in other words):

- A booking request is never mapped onto a `canLogin:true` member.

## INV-ADDPAY-011

11 sentences before, 11 after; 3 unchanged word for word.

| # | Old sentence | Now |
| --- | --- | --- |
| 1 | A DECLINED request is untouchable by every other actor. | Unchanged. |
| 2 | In the SAME transaction as the `DECLINED` claim, the decline retires any outstanding `SENT` quote (`SENT` -> ~~`SUPERSEDED`; `SUPERSEDED` = admin retired it, distinct from a~~ [+`SUPERSEDED`, never the+] requester-cancel `CANCELLED`). | Dropped "`SUPERSEDED` = admin retired it": rationale (the state machine defines the status). "distinct from a requester-cancel" kept as "never the requester-cancel `CANCELLED`". |
| 3 | Because `loadSentQuoteByToken` requires `status === SENT`, that ~~retirement~~ alone `409`s all four requester quote actions (accept / modify / query / cancel) on a still-live link, and the pre-expiry reminder ~~cron (which selects~~ [+cron, selecting+] only `SENT` ~~quotes)~~ [+quotes,+] skips ~~the declined request instead of nudging~~ it. | Dropped "instead of nudging": rationale. Rest wording only. |
| 4 | ~~As defence-in-depth against a request finalised between a requester POST's token load and its write, acceptance~~ [+Acceptance+] and the modify/query re-status each claim the exact `SENT` quote and `QUOTE_SENT` request under the global lock ~~(#3415):~~ [+(#3415), so+] a late accept or modify/query `409`s (no new booking, Payment, or PaymentLink; no resurrection to `MODIFICATION_REQUESTED`/`QUERY_PENDING`). | Dropped "As defence-in-depth against a request finalised between a requester POST's token load and its write": rationale (cites #3415, which the entry keeps). The claim under the global lock and its 409s are kept. |
| 5 | Approve's `convertedBookingId` idempotency returns the one existing booking (#1232). | Unchanged. |
| 6 | Per-teacher hut-leader records, when the booking's lodge ticks teachers (#3819), are always created fresh. | Unchanged. |
| 7 | ~~The~~ [+Officer approval's conversion re-validates the+] held ~~owner is re-validated at officer approval's conversion:~~ [+owner:+] if a ~~previously~~ mapped contact is no longer a valid non-login contact ~~by then~~ (login enabled, archived, deactivated, role changed), ~~the~~ approval still succeeds ~~—~~ [+with+] a fresh non-login contact ~~is substituted~~ [+substituted,+] and ~~both~~ a durable admin-attention audit row (`booking_request.owner_substituted`) and an active `admin-owner-substitution` ~~admin~~ email alert (gated by ~~the `adminXeroSyncError` preference, F20 residual #2 /~~ [+`adminXeroSyncError`,+] #1377) are raised ~~post-commit so the substituted Xero contact can be reconciled.~~ [+post-commit.+] | Same rule. Dropped "F20 residual #2": history (cites #1377, kept). Dropped "so the substituted Xero contact can be reconciled": rationale. "previously", "by then": wording only. |
| 8 | ~~When~~ [+With+] the Xero module ~~is~~ off, the manual-invoice admin notification names the resolved booking ~~owner (the mapped contact when mapped),~~ [+owner,+] not the raw request school/contact. | Dropped "(the mapped contact when mapped)": the resolved owner is the mapped contact when one is mapped, so the parenthesis restated it. |
| 9 | Headcount or tier changes ~~still~~ go through the admin re-quote flow, and unconfirmed lists inside the prompt window surface on the stuck-state dashboard. | Dropped "still": wording only. |
| 10 | Standard edit paths (batch modify, date change, guest add, single-guest removal, and the modify-quote preview) refuse such ~~bookings rather than silently repricing every guest at season rates —~~ [+bookings;+] the change is made by re-pricing or ~~issuing~~ a revised quote from the booking request. | Dropped "rather than silently repricing every guest at season rates": rationale. |
| 11 | The one exception (#1099) is identity-only edits: guest name fixes never run the pricing engine ~~— stored~~ [+(stored+] totals, per-guest ~~prices,~~ [+prices+] and night rows are echoed back unchanged on every booking, quoted or ~~not —~~ [+not),+] so they pass the ~~block, and~~ [+block;+] quoted bookings are ~~additionally~~ [+also+] exempt from the paid-name ~~lock (renaming placeholder students after the school has paid its invoice is the intended workflow).~~ [+lock.+] | Dropped "(renaming placeholder students after the school has paid its invoice is the intended workflow)": rationale. "additionally" became "also": wording only. |

## INV-ADDPAY-017

15 sentences before, 15 after; 3 unchanged word for word.

| # | Old sentence | Now |
| --- | --- | --- |
| 1 | A net-positive booking edit that mixes a price reduction with a larger late-change fee bills Xero the SIGNED components on one supplementary invoice (#1356): a negative price-adjustment line beside the positive fee line, so the invoice total and the payment recorded against the Stripe clearing account both equal the net the member was actually charged — the same net the additional Stripe PaymentIntent captured. | Unchanged. |
| 2 | ~~The negative line~~ [+It+] posts to the `hutFeeRefunds` account mapping, like every other give-back (a club that prefers a single ledger line maps `hutFeeRefunds` to the same code as `hutFeesIncome`); positive lines stay on `hutFeesIncome`. | "The negative line" became "It", referring to the negative component in the sentence before. |
| 3 | Clamping the negative component would over-record income and Stripe-bank receipts by the dropped reduction and break bank reconciliation. | Rationale. The rule is the new sentence "The negative component is never clamped." |
| 4 | A supplementary invoice exists only for a positive net; a mixed-sign edit whose net is zero or negative settles through the modification credit-note paths, and both the outbox enqueue and the executor refuse (skip, replay-safely) rather than gross-bill the fee. | Unchanged. |
| 5 | The booking-vs-Xero repair pass applies the same rule: it verifies supplementary invoices against the modification net and queues missing ones with the signed components. | Unchanged. |
| 6 | On the credit-note side the repair pass sizes by STORED evidence (#1427): abs(net) is only an upper ~~bound, because the primary path caps the credit at the policy-limited settlement the modification row cannot reconstruct.~~ [+bound.+] | Dropped "because the primary path caps the credit at the policy-limited settlement the modification row cannot reconstruct": rationale. |
| 7 | Queue actions and the amount-evidence expectation prefer the resolved note's own enqueue payload ~~(then oldest-first — the first enqueue is the primary-path settlement decision;~~ [+(oldest-first;+] CANCELLED attempts rank last), ~~and replaying that amount~~ [+whose replay+] rebuilds the identical amount-embedding correlation key, so ~~the local outbox dedup holds~~ [+it dedups locally+] and ~~a recent attempt that already reached Xero dedups~~ within Xero's idempotency window — then link metadata, then executed note totals, then (last resort) a bare legacy payload. | Dropped "the first enqueue is the primary-path settlement decision": rationale. The order (enqueue payload, oldest-first, CANCELLED last, then link metadata, executed totals, legacy payload) and the dedup consequence are kept. |
| 8 | Operation evidence, object resolution, and blocking detection are all discriminated by the ~~operation's~~ queue-type hint: the immutable `queueType` COLUMN (#1347), then the payload's own name, then the correlation-key ~~segment — decisive for the pre-column executed ledger, whose payloads were overwritten at dispatch before the column backfill copied them.~~ [+segment.+] | Dropped "decisive for the pre-column executed ledger, whose payloads were overwritten at dispatch before the column backfill copied them": history. |
| 9 | An account-credit-note op beside the invoice-applied note (same entityType/operationType) therefore never sizes, resolves as, blocks, or pollutes the mismatch evidence of the invoice-applied ~~note — in the worst case that confusion allocated the member's UNAPPLIED account-credit note against the already-paid primary invoice (double-refund exposure).~~ [+note.+] | Dropped "in the worst case that confusion allocated the member's UNAPPLIED account-credit note against the already-paid primary invoice (double-refund exposure)": rationale. |
| 10 | A net-negative modification positively settled by an account credit note (link role or executed op hint) is complete ~~as-is: it has no invoice-applied note to repair~~ [+as-is+] and produces no finding. | Dropped "it has no invoice-applied note to repair": rationale. |
| 11 | A stored amount outside (0, abs(net)] is ignored as inconsistent, so an over-sized note still flags against abs(net); ~~the deliberate limit of evidence-first is that~~ a wrongly-enqueued amount INSIDE the range reads as the app's recorded decision and reports ~~clean — the alternative (flagging every non-abs(net) note) drowned real drift in a false positive on every policy-tiered booking.~~ [+clean.+] | Dropped "the deliberate limit of evidence-first is that": wording (the limit itself is kept). Dropped "the alternative (flagging every non-abs(net) note) drowned real drift in a false positive on every policy-tiered booking": rejected alternative (rationale). |
| 12 | When no stored evidence exists and the payment has captured money (by aggregate status or a captured transaction row), BOTH the missing-note queue and the missing-allocation queue become manual-review findings instead of auto-applying ~~abs(net); auto-queueing abs(net) remains correct~~ [+abs(net), which stays+] only for the no-captured-payment ~~case, where the full delta is a pure bookkeeping correction~~ [+case+] (#1015). | Dropped "where the full delta is a pure bookkeeping correction": rationale. |
| 13 | A live-but-not-retryable credit-note or allocation operation surfaces as blocked rather than silence ~~(and a~~ [+(a+] FAILED-unretryable one says so, not "pending"). | Wording only. |
| 14 | The manual retry stack replays the operation's STORED amounts first ~~(the #1354 queued-payload-first rule): the Xero idempotency key embeds the amounts,~~ [+(#1354),+] so ~~replaying the enqueued values keeps~~ the retry ~~deduplicable against the original attempt, preserves~~ [+stays deduplicable, keeps+] a policy-limited credit-note ~~settlement the modification row does not record,~~ [+settlement,+] and ~~lets~~ [+keeps+] the enqueue-time `queueType` ~~distinguish~~ [+that tells+] an unapplied account-credit note from an invoice-applied one. | Dropped "the #1354 queued-payload-first rule" label (the #1354 citation stays) and "the Xero idempotency key embeds the amounts": rationale. Kept: stored amounts first, retry stays deduplicable, the policy-limited settlement is kept, and the enqueue-time `queueType` tells an unapplied account-credit note from an invoice-applied one (restored by the earlier review round). |
| 15 | Only fully-legacy rows fall back to the signed modification record — a rebuilt supplementary invoice keeps its reduction and a rebuilt credit note refunds the absolute net, never the absolute price component ~~alone (which would over-credit by the fee).~~ [+alone.+] | Dropped "(which would over-credit by the fee)": rationale. |

New sentences (each carries meaning listed above, in other words):

- The negative component is never clamped.

## INV-ADDPAY-023

22 sentences before, 17 after; 6 unchanged word for word.

| # | Old sentence | Now |
| --- | --- | --- |
| 1 | **Who may PAY one. | Unchanged. |
| 2 | The member-facing surfaces use a second, deliberately wider list, ~~`ADDITIONAL_PAYABLE_BOOKING_STATUSES` —~~ [+`ADDITIONAL_PAYABLE_BOOKING_STATUSES`:+] the owed list plus `PAYMENT_PENDING`, which the owed list drops only ~~to keep~~ [+so+] the two admin queue counts ~~summable.~~ [+sum.+] | Restored in this round: "deliberately" and "which the owed list drops only so the two admin queue counts sum" (fact restored in this round). |
| 3 | Both surfaces that can move money gate on it: the booking page's `AdditionalPaymentCard` and `GET /api/bookings/[id]/additional-payment-secret`. | Unchanged. |
| 4 | The member dashboard's owed total ~~is scoped instead by~~ [+uses+] its ~~own~~ [+own, wider+] query (`ACTIVE_BOOKING_STATUSES` + ~~`COMPLETED`), wider again.~~ [+`COMPLETED`).+] | Dropped "wider again" kept as "its own, wider query": wording only. |
| 5 | **Every one of them excludes CANCELLED and BUMPED**, ~~and that is~~ the invariant: a member is never shown, and can never complete, a card payment for a booking the club has stopped counting. | Dropped "and that is": wording only. |
| 6 | Enforcement is not cosmetic — cancellation marks the additional intent `FAILED` without zeroing the amount, and the booking cancel asks Stripe to cancel only an intent that was still *outstanding*, so an intent that had already failed (a declined card) stays confirmable at Stripe. | Fact restored in this round: now the sentence "Cancellation marks the additional intent `FAILED` without zeroing the amount, and a booking cancel cancels at Stripe only an outstanding intent, so a declined one stays confirmable at Stripe; this gate stops the app offering or completing it, and a capture that still lands is refunded by the late-capture backstop (#1350)." Dropped "Enforcement is not cosmetic": rationale. |
| 7 | Before this gate the owner of a cancelled booking could open it, be offered "pay this extra", fetch a live client secret and complete the charge; the late-capture backstop (#1350) auto-refunded and alerted, but the member had still been charged for a booking that no longer existed. | History (the behaviour before the gate). Its live fact, that the #1350 late-capture backstop refunds a capture that still lands, is restored in this round in the sentence above. |
| 8 | A credit-paid card ask ([INV-PAY-047]) is raised only on these statuses. | Unchanged. |
| 9 | **The rule is about a RETIRED OBLIGATION, of which a cancelled booking is one case and a SUPERSEDED ask is the other (#3340). | Unchanged. |
| 10 | A booking edit that raises a new extra retires the extra before it: minting the replacement ADDITIONAL PaymentIntent queues every other outstanding one on that payment for cancellation, a declined one included (#4422). | Unchanged. |
| 11 | Until #3340 the cancellation was only *enqueued* for the five-minute recovery cron, so the retired intent stayed confirmable — measured at 4 minutes 5 seconds in the live case, and a member's card confirm landed inside it. | History and measurement (4 minutes 5 seconds in the live case). |
| 12 | The same shape as a cancelled booking, and the same harm: a member charged against an obligation the club had already withdrawn. | Rationale. |
| 13 | Three things close it; each alone leaves the charge possible. | Kept in other words: "All three of these are required." |
| 14 | The cancellation is attempted SYNCHRONOUSLY at mint, before the new client secret is ~~returned, with the enqueued operation kept as the durable backstop for a provider failure.~~ [+returned.+] | Dropped "with the enqueued operation kept as the durable backstop for a provider failure": kept in other words in the best-effort sentence ("the queued operation is the durable guarantee, including for a provider failure"). |
| 15 | The secret route returns the INTENT'S own amount and id, so the figure a member reads and the intent the button confirms cannot come from different places. | Unchanged. The reason clause "so the figure a member reads and the intent the button confirms cannot come from different places" was cut in the first draft and is a fact restored in this round. |
| 16 | And `<Elements>` is keyed on the client secret, because Stripe treats `options.clientSecret` as immutable after mount — without the key a changed secret rebinds nothing and the mounted form goes on confirming the intent it was born with. | Kept: "And `<Elements>` is keyed on the client secret." Dropped "because Stripe treats `options.clientSecret` as immutable after mount; without the key a changed secret rebinds nothing and the mounted form goes on confirming the intent it was born with": rationale. |
| 17 | **"Cancelled at mint" is BEST-EFFORT, and the queued operation is the durable ~~guarantee.~~ [+guarantee**, including for a provider failure.+] | "with the enqueued operation kept as the durable backstop for a provider failure" from the old mint sentence lands here: "including for a provider failure". |
| 18 | The immediate attempt cannot run when the recovery row is not claimable — most often because a FIRST cancel attempt failed and left it in a five-minute backoff, which is the window the live incident was measured in. | "The immediate attempt cannot run when the recovery row is not claimable" kept as "When the recovery row is not claimable". Dropped "most often because a FIRST cancel attempt failed and left it in a five-minute backoff, which is the window the live incident was measured in": a fact about live behaviour (the first-cancel backoff) plus a measurement; moved to #3340. The rule (the intent stays confirmable until the cron reaches it, and a capture is refunded, not prevented) is kept. |
| 19 | ~~The~~ [+When the recovery row is not claimable, the+] retired intent ~~then~~ stays confirmable until the cron reaches it, and a capture ~~landing~~ in that window is caught by the compensating refund ~~below rather than~~ [+below, not+] prevented. | Wording only. |
| 20 | Every declined immediate attempt is logged with the intent it left ~~live, so such a charge can be explained, not investigated from scratch.~~ [+live.+] | Dropped "so such a charge can be explained, not investigated from scratch": rationale. |
| 21 | ~~When~~ [+A refund of+] a capture ~~lands~~ on a retired intent ~~anyway, the refund that follows~~ is announced once per recovery row (#4690): a `booking.payment.superseded_payment_refunded` audit row, a REFUNDED `BookingEvent` (discriminated so the cancellation narrative never reads it as a settlement clause), an email naming what came back and what is still owing, and an admin ~~alert.~~ [+alert ([INV-PAY-047]).+] | Wording only; the [INV-PAY-047] link now sits on this sentence. |
| 22 | Before #3340 Stripe's receipt was the entire notice ([INV-PAY-047]). | History. |

New sentences (each carries meaning listed above, in other words):

- Cancellation marks the additional intent `FAILED` without zeroing the amount, and a booking cancel cancels at Stripe only an outstanding intent, so a declined one stays confirmable at Stripe; this gate stops the app offering or completing it, and a capture that still lands is refunded by the late-capture backstop (#1350).
- All three of these are required.
- And `<Elements>` is keyed on the client secret.

## INV-ADDPAY-030

19 sentences before, 10 after; 7 unchanged word for word.

| # | Old sentence | Now |
| --- | --- | --- |
| 1 | **A soft-deleted booking is always `CANCELLED`, and stays that way** (#2674). | Unchanged. |
| 2 | `Booking.deletedAt` has exactly one writer — `softDeleteCancelledBooking` in `src/lib/booking-delete.ts`, which refuses any status other than `CANCELLED` — nothing anywhere transitions a booking back out of `CANCELLED`, and `deletedAt` is never cleared. | Unchanged. |
| 3 | Two consequences follow, and both are load-bearing: | Unchanged. |
| 4 | **A fixture carrying `deletedAt` beside a live status models a shape production cannot emit. | Unchanged. |
| 5 | Deletion is not an orthogonal "archived" flag layered over any ~~status, which is what the schema shape alone would suggest.~~ [+status.+] | Dropped "which is what the schema shape alone would suggest": rationale. |
| 6 | **Most booking routes refuse a deleted booking only INCIDENTALLY**, through a status gate that excludes `CANCELLED` rather than through any deletion check. | Unchanged. |
| 7 | A sweep of all 27 exported methods under `src/app/api/bookings/[id]/**` (#2674) found, **before** the guards added by that issue: **4** consulting `deletedAt` directly (`additional-payment-secret` GET, `requested-room/options` GET, `send-guest-payment-link` POST, `[id]` DELETE); **17** methods refusing a deleted booking only via some other guard; **4** genuinely reaching a write (`confirm-modification-payment` POST, `guests/[guestId]/consent` POST, `exception-requests/[requestId]` PATCH, `refund-request` POST); and **2** read-only GETs that check nothing and will serve a deleted booking's data to its own owner (`change-requests`, `refund-request`). 4 + 17 + 4 + 2 = 27. | Measurement (the #2674 census). To be posted on #2674. |
| 8 | **After** the guards — `arrival-time` PUT and DELETE, `refund-request` POST, and the `booking: { deletedAt: null }` relation filter inside `cancelModificationExceptionRequest` — the split is **8** direct, **15** incidental, **2** still reaching a write, and the same **2** unguarded reads. | Measurement (the census after #2674's guards). To be posted on #2674. |
| 9 | **After #2700 the split is 11 / 15 / 1 / 0 = 27**, re-measured by enumerating all 27 methods rather than by adjusting the arithmetic. #2700 closed the consent write and both reads, so: **11** consult `deletedAt` directly **and refuse** (the 8 above, plus `guests/[guestId]/consent` POST through `member-guest-consent-service.ts`, plus `change-requests` GET and `refund-request` GET); **15** refuse only incidentally, unchanged, because #2700 touched none of them; **1** consults `deletedAt` directly and **deliberately writes anyway** (`confirm-modification-payment` POST — see `INV-ADDPAY-036`); and **0** unguarded reads remain. | Measurement (the census after #2700). To be posted on #2700. The one route that consults `deletedAt` and writes anyway is named in the kept sentence about consulting versus refusing. |
| 10 | **The first and third categories are both "consults `deletedAt`", and they are split on what the route then DOES**, so the partition stays disjoint and still sums to 27. | Measurement (how the census partitions). |
| 11 | Counting "routes that consult `deletedAt`" gives **12**, not 11, and a reader who adds the categories expecting that number will think one is missing. | Measurement. |
| 12 | ~~The distinction is the point: consulting the column~~ [+Consulting `deletedAt`+] is not the same act as refusing on ~~it, which is~~ [+it: `confirm-modification-payment` POST consults it and deliberately writes anyway (`INV-ADDPAY-036`), and `INV-ADDPAY-031` records+] the same lesson ~~`INV-ADDPAY-031` records~~ about `send-guest-payment-link`. | Same meaning; "The distinction is the point" is rationale. The kept sentence now names `confirm-modification-payment` POST as the route that consults and writes anyway. |
| 13 | So "this route is safe" is not the same claim as "this route checks", and a change to a status rule can uncover a write nobody meant to expose. | Unchanged. |
| 14 | Any NEW booking-scoped write should carry the guard explicitly rather than inherit the coincidence. | Unchanged. |
| 15 | Two earlier revisions of this paragraph were wrong, and both errors are worth naming because each would have sent someone to the wrong place. | History (earlier wrong revisions). |
| 16 | The first said 15 rather than 17 incidental and omitted the reads entirely, so its figures summed to 23 and four methods went unaccounted for. | History. |
| 17 | The second counted `cancel-preview` GET among the unguarded reads: it is not one. | History. |
| 18 | That route rejects any status outside `PENDING`/`PAYMENT_PENDING`/`CONFIRMED`/`PAID` with a `400` before it builds any payload, and by the first clause of this invariant a soft-deleted booking is always `CANCELLED` — so it refuses every deleted booking, unconditionally, and returns no booking data. | Measurement detail on `cancel-preview` GET. Its refusal follows from the kept rule that a soft-deleted booking is always `CANCELLED` and the kept rule about incidental refusal. |
| 19 | It is an incidental refusal, which is exactly the category this invariant exists to distinguish from a real check. | Rationale. |

New sentences (each carries meaning listed above, in other words):

- The per-route census of `src/app/api/bookings/[id]/**` is on #2674 and #2700.

## INV-ADDPAY-034

32 sentences before, 16 after; 10 unchanged word for word.

| # | Old sentence | Now |
| --- | --- | --- |
| 1 | **Five surfaces tell an entitled reader the booking was cancelled or removed instead of answering a bare "not found", and they share ONE sentence to do it** — `DELETED_BOOKING_MESSAGE` in `src/lib/deleted-booking-refusal.ts`. | Unchanged. |
| 2 | Three are API answers (#2700, owner decision 10 Aug 2026): `guests/[guestId]/consent` POST, `change-requests` GET and `refund-request` GET. | Unchanged. |
| 3 | Two are the pages an old club email lands on (#5266, owner decision 20 Nov 2026), both rendering `src/components/removed-booking-notice.tsx`: | Unchanged. |
| 4 | **The booking page**, for the booking's owner or a member guest on it — whom the page would admit if the booking were live. | Unchanged. |
| 5 | Role grants nothing: a Booking Officer or read-only admin not on the booking gets the plain `notFound()`; a Full Admin keeps the record view. | Unchanged. |
| 6 | **The delegate consent page**, for the consent target or the family adult the delegate rule accepts. | Unchanged. |
| 7 | The delegate learns nothing new: the consent POST already tells them this sentence (`INV-ADDPAY-035`). | Rationale. |
| 8 | Everybody else — another member, a forwarded link, a guessed id — gets the page's plain "not found", by the same database reads as an id that never existed. | Unchanged. |
| 9 | A signed-out visitor is sent to sign in first. | Unchanged. |
| 10 | Deleted drafts are hard-deleted and stay "not found" for everyone. | Unchanged. |
| 11 | **Enforced. | Kept in other words: "**Enforced** by `deleted-booking-refusal-callers.test.ts` ...". |
| 12 | `src/lib/__tests__/deleted-booking-refusal-callers.test.ts` fails on any other importer of the module or the component, and asserts per surface that the sentence sits below that surface's authorisation check. | Kept in other words in the new "Enforced" sentence (no other importer; the sentence below each surface's authorisation check). |
| 13 | [+**Enforced** by `deleted-booking-refusal-callers.test.ts` (no other importer of the module or the component; the sentence below each surface's authorisation check), and by+] `booking-detail-entry.test.ts` and `member-guest-delegate-page.test.ts` ~~pin the identical~~ [+(identical+] reads and answer for "never existed" and "removed, not ~~yours".~~ [+yours").+] | Same; joined to the "Enforced" sentence. |
| 14 | **This departs from `INV-ADDPAY-031`'s byte-identical-body half on purpose. | Kept, joined to the next sentence. |
| 15 | Disclosing that a record existed and is gone is normally an oracle. | Rationale. |
| 16 | ~~It is not one here because~~ [+**This departs from `INV-ADDPAY-031`'s byte-identical-body half on purpose**: on all five+] **the sentence sits after the authorisation ~~check** on all five:~~ [+check**, so only somebody already entitled+] to ~~see~~ [+the record sees+] it ~~you must already be the~~ [+(the+] guest, an accepted delegate for them, the owner, or ~~(on~~ [+on+] the ~~APIs)~~ [+APIs+] an ~~admin.~~ [+admin).+] | Same rule: the sentence sits after the authorisation check on all five, so only someone already entitled to the record sees it. |
| 17 | Disclosure to somebody already entitled to the record is not an oracle. | Rationale. |
| 18 | The ordering half has no exception. | Unchanged. |
| 19 | **Why say anything at all. | Rationale. |
| 20 | "Booking not found" is a dead end that reads as a fault; "cancelled or removed" is an explanation the reader can act on, which is what the owner asked for somebody arriving from an old club email. | Rationale (the #5266 owner decision is cited by the kept sentence). |
| 21 | **What the sentence must NOT carry, and both exclusions are load-bearing:** | Kept in other words: "**The sentence never carries who deleted the booking, nor the booking owner's name.**" Dropped "both exclusions are load-bearing": rationale. |
| 22 | **Who deleted it. | Kept in the new sentence above. |
| 23 | The guest does not need it, the system cannot always assert it accurately, and naming an actor invites the reader to wonder whether somebody made a mistake. | Rationale. |
| 24 | **The booking owner's name. | Kept in the new sentence above. |
| 25 | That would leak a member's identity on a booking the club has deleted. | Rationale. |
| 26 | "Contact the club" costs the reader nothing. | Rationale. |
| 27 | **The status stays 404, not 410.** 404 is what `INV-ADDPAY-031` already fixed across this route folder and what every existing client treats as "gone"; the decision changed the BODY, not the status. | "The status stays 404, not 410" kept (joined to the next sentence). Dropped "404 is what `INV-ADDPAY-031` already fixed across this route folder and what every existing client treats as gone; the decision changed the BODY, not the status": rationale. |
| 28 | ~~It is uniform~~ [+**The status stays 404, not 410**,+] for every role including a Full ~~Admin —~~ [+Admin;+] the record-viewing exemption on `bookings/[id]/page.tsx` belongs to the page, not to the APIs beneath it. | Same rule. |
| 29 | **A route may carry both bodies at once, and `refund-request` ~~does.~~ [+does**: its POST keeps the byte-identical `Booking not found` settled by #2674, its GET this sentence, both after the same 403.+] | Same; joined to the next sentence. |
| 30 | ~~Its~~ [+**A route may carry both bodies at once, and `refund-request` does**: its+] POST keeps the byte-identical `Booking not found` settled by ~~#2674;~~ [+#2674,+] its GET ~~carries~~ this ~~sentence.~~ [+sentence, both after the same 403.+] | Same. |
| 31 | That is not drift: both sit after the same 403, so the one person who can see either learns the same fact from both. | "both sit after the same 403" kept in the sentence above. "That is not drift ... learns the same fact from both": rationale. |
| 32 | Pinned by "answers a DIFFERENT body from the POST on the very same deleted booking" in ~~`src/app/api/bookings/[id]/refund-request/__tests__/route-deleted-booking.test.ts`, so a later reader who notices the difference finds it asserted rather than accidental.~~ [+`refund-request/__tests__/route-deleted-booking.test.ts`.+] | Dropped "so a later reader who notices the difference finds it asserted rather than accidental": rationale. The test path is shortened to its folder-relative name. |

New sentences (each carries meaning listed above, in other words):

- **The sentence never carries who deleted the booking, nor the booking owner's name.**

## INV-ADDPAY-035

15 sentences before, 13 after; 10 unchanged word for word.

| # | Old sentence | Now |
| --- | --- | --- |
| 1 | **A soft-deleted booking takes no member-guest consent answer, from any role, on either arm** (#2700, owner decision 10 Aug 2026, superseding the first bullet of `INV-ADDPAY-032`). | Unchanged. |
| 2 | `respondToMemberGuestConsent` refuses with 404 and `INV-ADDPAY-034`'s shared sentence. | Unchanged. |
| 3 | Nothing is recorded: no status claim, no bed reconcile, no hosting-queue drain, no audit entry, and **no email to the booking owner** about a record the club has deleted. | Unchanged. |
| 4 | Both arms needed closing, and the APPROVE arm was the more direct of the two: it took its claim having read neither `status` nor `deletedAt`, because the booking was loaded only to pick a lodge lock. | History (the APPROVE arm's defect before #2700). |
| 5 | The DECLINE arm additionally recorded a BLOCKED response outside the transaction it rolls back — the refusal now lands before that transaction is opened, so that path is unreachable too. | History; its live fact is kept as the new sentence "The refusal lands before the DECLINE arm's transaction is opened, so no BLOCKED response is recorded either." |
| 6 | **The guard is asserted TWICE and both are required. | Unchanged. |
| 7 | An unlocked pre-read produces the right answer cheaply and keeps the refusal out of the transaction; a second read **inside** the transaction, after `pg_advisory_xact_lock(1)`, is what makes it true. | Unchanged. |
| 8 | `softDeleteCancelledBooking` takes that same key, so a deletion committing between the two reads is serialised behind the consent transaction and seen by the locked read. | Unchanged. |
| 9 | Removing either one fails a named test in `src/lib/__tests__/member-guest-consent-deleted-booking.test.ts`. | Unchanged. |
| 10 | **The guard cannot live in the ~~route, and that is not a style preference.~~ [+route.+] | Dropped "and that is not a style preference": rationale. |
| 11 | The route's pre-read proves only that the guest row belongs to the booking — not that the caller is the target or an accepted ~~delegate.~~ [+delegate — so a check there would hand somebody holding a guessed pair of ids a 404-versus-403 oracle, which `INV-ADDPAY-031`'s ordering half forbids.+] | Same; joined to the next sentence. |
| 12 | ~~A~~ [+The route's pre-read proves only that the guest row belongs to the booking — not that the caller is the target or an accepted delegate — so a+] check there would hand somebody holding a guessed pair of ids a 404-versus-403 oracle, which ~~is exactly what~~ `INV-ADDPAY-031`'s ordering half ~~forbids and exactly the defect `send-guest-payment-link` had.~~ [+forbids.+] | Dropped "exactly the defect `send-guest-payment-link` had": history. |
| 13 | **The route's uniform 403 still wins wherever it applies. | Unchanged. |
| 14 | A non-existent booking, a non-existent guest row, a guest row on another booking, an already-answered request, and a caller who is neither target nor delegate all keep answering the same 403 with the same body on a deleted booking as on a live one. | Unchanged. |
| 15 | The new message is reachable only after all of those have passed. | Unchanged. |

New sentences (each carries meaning listed above, in other words):

- The refusal lands before the DECLINE arm's transaction is opened, so no BLOCKED response is recorded either.

## INV-ADDPAY-036

40 sentences before, 31 after; 9 unchanged word for word.

| # | Old sentence | Now |
| --- | --- | --- |
| 1 | **A booking modification payment captured against an already-deleted booking is RECORDED and queued for a person; it is never refused, and never automatically refunded from that path** (#2700, owner decision 10 Aug 2026, superseding the second bullet of `INV-ADDPAY-032`). | Unchanged. |
| 2 | The owner rejected both of the alternatives: recording it silently leaves a ledger row against a ghost booking with nobody told, and refusing it leaves the club holding a member's money with no record of it at all. | Rejected alternatives (rationale). To be posted on #2700. |
| 3 | Three obligations follow, and all three are the rule: | Kept in other words: "Every obligation below is the rule:" (the list has five bullets; the old 'Three' was a miscount). |
| 4 | **`confirm-modification-payment` POST does not refuse. | Unchanged. |
| 5 | Stripe has already captured by the time it is called; a 404 would leave a captured payment with no ledger row, which is worse than a ledger row against a deleted booking. | Kept: "Stripe has already captured by the time it is called." Dropped "a 404 would leave a captured payment with no ledger row, which is worse than a ledger row against a deleted booking": rationale. |
| 6 | It is the one method on this prefix that consults `deletedAt` and deliberately writes ~~anyway, which is why the `INV-ADDPAY-030` census counts it separately from the eleven that refuse.~~ [+anyway (`INV-ADDPAY-030`).+] | Dropped "which is why the `INV-ADDPAY-030` census counts it separately from the eleven that refuse": measurement (the census, to be posted on #2674 and #2700). The cross-reference to `INV-ADDPAY-030` stays. |
| 7 | **It decides from a FRESH read of `deletedAt`, not from the one it opened with. | Unchanged. |
| 8 | The handler's opening read happens before `getPaymentIntent` — a live Stripe round trip — so deciding from it covers only the ordering where the booking was already deleted when the handler looked. | Kept in other words: "The opening read precedes the live `getPaymentIntent` round trip". Dropped "deciding from it covers only the ordering where the booking was already deleted": rationale. |
| 9 | In the other ordering the DELETE commits while the handler is talking to Stripe, and deciding from the stale value recorded the capture and raised nothing: the exact state this rule says cannot occur. | History (what the stale read did before the fix). |
| 10 | The [+opening read precedes the live `getPaymentIntent` round trip, so the+] flag is ~~therefore~~ re-read immediately before the decision, and **either** read seeing a deletion is enough ~~— nothing in the tree un-deletes a booking~~ (one writer of `deletedAt`, no restore ~~path), so the two reads can only disagree in one direction.~~ [+path).+] | Dropped "nothing in the tree un-deletes a booking" and "so the two reads can only disagree in one direction": rationale; the fact is kept as "(one writer of `deletedAt`, no restore path)". |
| 11 | The re-read is skipped when the first read already answered. | Unchanged. |
| 12 | **It raises an OPEN `ManualRefundTask`** (`bookingId`, `paymentId`, `amountCents`, `reason`, `status: OPEN`) after recording the payment and before the audit entry, so a human decides whether to refund. | Unchanged. |
| 13 | `status: OPEN` is written explicitly rather than inherited from the schema ~~default, so the property is the code's and provable without a database.~~ [+default.+] | Dropped "so the property is the code's and provable without a database": rationale. |
| 14 | The raise is idempotent on the **payment intent** — matched on `bookingId + paymentId + this intent's reason` across every status — so a retry raises nothing, and the unrelated cash/manual settlement task `booking-cancel.ts` can hold on the same booking is never mistaken for it. | Unchanged. |
| 15 | ~~Raising it is best-effort in exactly one sense: a~~ [+A raise+] failure is logged loudly and never turned into a ~~500, because~~ [+500:+] the money IS ~~recorded~~ [+recorded,+] and a retry ~~would take~~ [+takes+] the already-captured early return and never ~~reach~~ [+reaches+] the raise again. | Fact restored in this round: "and a retry takes the already-captured early return and never reaches the raise again". Dropped "Raising it is best-effort in exactly one sense": wording only. |
| 16 | **The raise is fenced against a refund that already happened**, under the same ~~`pg_advisory_xact_lock(1)`.~~ [+`pg_advisory_xact_lock(1)`: it re-reads the transaction row and skips when `refundedAmountCents` covers the capture.+] | Same; joined to the "So the raise re-reads" sentence. |
| 17 | The close described below only catches a webhook that arrives after the task exists; a webhook that completes entirely inside the confirm route's own Stripe round trip leaves nothing to close, and the route then writes `SUCCEEDED` back over the `REFUNDED` status and would raise a task for money Stripe has already returned — one an operator cannot even complete, because `applyLocalRefundAllocation` throws "Refund amount exceeds captured payments". | Live behaviour kept in other words: the webhook completing inside the route's Stripe round trip is the "Interleaved" bullet, and the route writing `SUCCEEDED` back over `REFUNDED` is "`markPaymentIntentTransactionSucceeded` overwrites the status but never the refunded total". Dropped "one an operator cannot even complete, because `applyLocalRefundAllocation` throws": rationale. |
| 18 | ~~So~~ [+**The raise is fenced against a refund that already happened**, under+] the ~~raise~~ [+same `pg_advisory_xact_lock(1)`: it+] re-reads the transaction row and skips when `refundedAmountCents` covers the capture. | Same. |
| 19 | That field, not `status`, ~~is what~~ decides it: `markPaymentIntentTransactionSucceeded` overwrites the status but never the refunded ~~total, so on this interleaving the status is the field that is lying.~~ [+total.+] | Dropped "so on this interleaving the status is the field that is lying": rationale (the fact is the kept clause about the status being overwritten). |
| 20 | **The deletion path closes the window rather than only handling the fallout. | Unchanged. |
| 21 | `softDeleteCancelledBooking` cancels the booking's in-flight PaymentIntents — both the base and the modification one — **after** the transaction commits, so no Stripe round trip happens while the global lock is ~~held and no provider timeout can roll back a deletion the admin was told nothing about.~~ [+held.+] | Dropped "and no provider timeout can roll back a deletion the admin was told nothing about": rationale. |
| 22 | It never throws, and it marks the local transaction FAILED **only** when Stripe confirms the ~~cancel; on~~ [+cancel (on+] `canceled: false` the intent ~~reached a terminal state on its own, possibly `succeeded`, and writing FAILED there would be a lie the confirm endpoint would immediately overwrite.~~ [+may have succeeded).+] | "reached a terminal state on its own, possibly `succeeded`" kept as "may have succeeded". Dropped "writing FAILED there would be a lie the confirm endpoint would immediately overwrite": rationale. |
| 23 | ~~The honest claim is that this~~ [+This+] makes the race **rare**, not ~~impossible —~~ [+impossible;+] the residue is what the task above exists for. | Dropped "The honest claim is that": wording only. |
| 24 | A cancellation that FAILS is **audited**, not only logged (`booking.delete.payment_intent_cancel.failed`, `outcome: "failure"`, category `payment`): the swallow is right, but the one outcome somebody has to act on — the window did not close — must not be visible only in the server log, and the soft-delete's own audit entry is written inside the transaction before Stripe is called, so it cannot carry it. | Kept: the failure is audited, with its action, outcome and category. Dropped "the swallow is right, but ... so it cannot carry it": rationale. |
| 25 | **No automatic refund from this path**, deliberately: it is a money movement triggered by a race, and if the DELETION was itself the mistake, refunding automatically compounds it rather than surfacing it. | Kept: "No automatic refund from this path." Dropped "deliberately: it is a money movement triggered by a race, and if the DELETION was itself the mistake, refunding automatically compounds it": rationale. |
| 26 | ~~**But~~ [+But+] a refund can still happen, from a DIFFERENT and older ~~path, and anyone reading the rule above needs to know it.~~ [+path.+] | Dropped "and anyone reading the rule above needs to know it": wording. |
| 27 | Since #1350 the Stripe webhook routes an additional payment captured on a `CANCELLED` booking through `handleCancelledBookingAdditionalPaymentSucceeded`, which refunds it in full ~~automatically —~~ [+automatically,+] and by the first clause of `INV-ADDPAY-030` a soft-deleted booking is always ~~`CANCELLED`, so that path covers deleted bookings too.~~ [+`CANCELLED`.+] | Dropped "so that path covers deleted bookings too": kept in other words (the sentence ends that a soft-deleted booking is always `CANCELLED`, the status the webhook refunds on). |
| 28 | The two orderings must not pay the member twice: | Unchanged. |
| 29 | **Webhook first** — it records and refunds; the confirm endpoint then finds the transaction already captured, takes its early return, and raises no task. | Unchanged. |
| 30 | Since #2760 the webhook writes the record itself in that case, already `DISMISSED` (`INV-ADDPAY-037`), so ~~"no task is raised" no longer means "no row exists" — it means~~ no OPEN ~~one does.~~ [+row exists.+] | Same meaning, shorter: no OPEN row exists. |
| 31 | **Confirm endpoint first** — it records and raises the task; the webhook's refund then ~~answers that task's whole question, so the webhook~~ **closes** it as `DISMISSED` with a ~~note.~~ [+note, never `COMPLETED` (which in `manual-refund-task-resolution.ts` means an operator handed the money back by hand and writes the local refund allocation).+] | Same; the old next sentence is folded into it. |
| 32 | `DISMISSED`, never `COMPLETED`: in `manual-refund-task-resolution.ts` COMPLETED means an operator handed the money back by hand and is what writes the local refund allocation, so COMPLETED here would be untrue AND would write a second allocation for one refund. | Kept in the "Confirm endpoint first" bullet. Dropped "so COMPLETED here would be untrue AND would write a second allocation for one refund": rationale. |
| 33 | `completedByMemberId` stays null because no member did it. | Kept: "`completedByMemberId` stays null." Dropped "because no member did it": rationale. |
| 34 | **Interleaved** — the webhook completes entirely inside the confirm route's own Stripe round ~~trip.~~ [+trip, so neither guard above fires; the raise's own refund fence covers it, which is why that fence sits inside the lock.+] | Same; the next two old sentences are folded in. |
| 35 | The route's already-captured early return does not fire (it read the status before the refund) and the close found no task (it ran before the raise), so neither of the two guards above applies. | Kept in other words: "so neither guard above fires". The parenthesised reasons are rationale. |
| 36 | The raise's own refund fence is what covers this one, and it is the reason that fence sits inside the lock rather than beside it. | Kept in other words: "the raise's own refund fence covers it, which is why that fence sits inside the lock". |
| 37 | Closing a task whose subject is already ~~resolved~~ [+resolved, or writing an already-`DISMISSED` row,+] moves no money, so ~~it does not contradict~~ [+neither contradicts+] the no-automatic-refund ~~rule; the refund it records is #1350's established behaviour and is not introduced by #2700.~~ [+rule.+] | Dropped "the refund it records is #1350's established behaviour and is not introduced by #2700": history. |
| 38 | Nor does #2760's write: an already-`DISMISSED` row asks nobody for anything and moves nothing. | Kept in the sentence above ("or writing an already-`DISMISSED` row"). |
| 39 | ~~**The consequence worth naming: on~~ [+On+] the common path where webhooks are healthy, the member is refunded automatically and the task is a record rather than a decision. | Wording only. |
| 40 | The task earns its place in the orderings where the webhook does not arrive, is disabled, or fails — which is precisely when the club would otherwise be holding money with nobody told. | Rationale. |

New sentences (each carries meaning listed above, in other words):

- Every obligation below is the rule:
- Stripe has already captured by the time it is called.
- A cancellation that FAILS is **audited**, not only logged (`booking.delete.payment_intent_cancel.failed`, `outcome: "failure"`, category `payment`).
- **No automatic refund from this path.
- `completedByMemberId` stays null.
- History and rejected alternatives: #2700 (and #2760, #1350).

## INV-ADDPAY-037

63 sentences before, 60 after; 49 unchanged word for word.

| # | Old sentence | Now |
| --- | --- | --- |
| 1 | **Every automatic refund of a late capture on a cancelled booking leaves a `ManualRefundTask`, and that row is visible on the operator surface rather than only in the database** (#2750, extended by #2760 — owner decision 10 Aug 2026). | Unchanged. |
| 2 | Extended again by #2773, an **orchestrator** decision the owner has not ruled on; reversible. | Unchanged. |
| 3 | The authority line under `INV-ADDPAY-039` covers every #2773 / #2774 clause in this file. | Unchanged. |
| 4 | **Both late-capture handlers record it. | Unchanged. |
| 5 | In `stripe-webhook-service.ts`, `handleCancelledBookingAdditionalPaymentSucceeded` (a payment for a *change* to a booking) and `handleCancelledBookingPaymentSucceeded` (the booking's OWN payment) route through one epilogue, `finishAutomaticLateCaptureRefund` (`src/lib/late-capture-record-recovery.ts`): one record writer, one `deletedAt` re-read, one alert decision. | Unchanged. |
| 6 | The writer, `recordAutomaticCancelledBookingRefundTask`, writes the row itself, already `DISMISSED`, whenever its `OPEN`-fenced close claims nothing, for both populations: a booking the club deleted, and one cancelled but still on ~~file (#1350's refund fires on `Booking.status === "CANCELLED"`, not on `deletedAt`).~~ [+file.+] | Dropped "(#1350's refund fires on `Booking.status === CANCELLED`, not on `deletedAt`)": a fact stated in `INV-ADDPAY-036` ("Since #1350 the Stripe webhook routes an additional payment captured on a `CANCELLED` booking ..."). |
| 7 | Only the confirm-modification-payment route raises an `OPEN` task under these `reason` sentences, for modification intents (#3639's approval task has its own), so on the primary path only the create arm fires. | Unchanged. "for modification intents" and "so on the primary path only the create arm fires" were cut in the first draft and are facts restored in this round. |
| 8 | Outside the two named exceptions below, every ordering on either path leaves exactly one row: a Stripe redelivery finds the writer's own row and creates nothing, a deletion between two deliveries resolves to the same row, and `booking-cancel.ts`'s cash-settlement task on the same booking and payment carries a different `reason`, so it neither blocks the create nor is mistaken for this row. | Unchanged. |
| 9 | Only the card is bounded, to thirty days; the row and the `booking.payment.refunded_after_cancellation` audit entry are permanent. | Unchanged. |
| 10 | **Four `reason` sentences, one per (capture kind, ~~population).~~ [+population):** "a booking modification payment" or "the booking's own payment", "already deleted" or "already cancelled".+] | Same; the next old sentence is folded in. |
| 11 | ~~The kind is~~ [+**Four `reason` sentences, one per (capture kind, population):**+] "a booking modification payment" or "the booking's own ~~payment"; the population is~~ [+payment",+] "already deleted" or "already cancelled". | Same: the kinds and populations listed in the heading sentence. |
| 12 | The sentence is stored on the row and printed on the finance ~~card, so~~ [+card;+] a primary capture never reuses the modification wording. | Wording only. |
| 13 | **The two exceptions**, stated here, on the card and in `docs/guides/payments.md`: | Unchanged. |
| 14 | **An operator resolved the confirm route's `OPEN` task by hand before Stripe's refund landed. | Unchanged. |
| 15 | That row carries the operator's note and `completedByMemberId`, so it matches neither the `OPEN`-fenced close nor `automaticallyRefundedManualRefundTaskFilter`, and the automatic refund reaches no card. | Unchanged. |
| 16 | The writer writes no second row (one `ManualRefundTask` per capture), the card's filter is never widened to admit actor-bearing rows (that would present a hand dismissal as an automatic refund), and the writer returns `alreadyRecorded: "hand-resolved"` and logs at **WARN** with the row's status. | Unchanged. "(that would present a hand dismissal as an automatic refund)" was cut in the first draft and is restored in this round, because `docs/UX_FLOW_HISTORY.md` and `automatic-refund-notices-card.tsx` say this entry carries that reasoning. |
| 17 | This carve-out is #2774 D1, the orchestrator's call; the owner has not ruled, and it is reversible. | Unchanged. |
| 18 | It covers a **`DISMISSED`** hand resolution; the **`COMPLETED`** variant is fenced by `INV-ADDPAY-039`. | Unchanged. |
| 19 | **The record write itself failing. | Unchanged. |
| 20 | The delivery still writes the `refunded_after_cancellation` entry (`recordLost`) and the alert, then answers 500 (#4149); a replay never refunds again, so the redelivery or the nightly self-heal writes the missing row once, with a `booking.payment.auto_refund_record_recovered` entry and the alert again. | Unchanged. |
| 21 | The writer adds `booking.payment.auto_refund_record_failed` (`severity: "critical"`, `outcome: "failure"`, `category: "payment"`, carrying the booking and the payment intent). | Unchanged. |
| 22 | While the row is missing that audit row is the recovery surface; removing it, or downgrading it to a log line, breaks this rule. | Unchanged. |
| 23 | **The writer's obligations, none of them optional:** | Unchanged. |
| 24 | **Already `DISMISSED`, never `OPEN`** (there is no work, and completing such a task throws from `applyLocalRefundAllocation`) **and never `COMPLETED`** (a second refund allocation for one refund). | Kept: "Already `DISMISSED`, never `OPEN` and never `COMPLETED`." Dropped the two parentheses ("there is no work, and completing such a task throws from `applyLocalRefundAllocation`"; "a second refund allocation for one refund"): rationale. |
| 25 | No allocation is written, no operator is queued, and the refund's amount and timing are untouched. | Unchanged. |
| 26 | **Idempotent on the payment intent. | Unchanged. |
| 27 | The key is `bookingId + paymentId + reason`, and every lookup matches all four sentences, both populations included ~~(`automaticCancelledBookingRefundTaskReasons`), because a booking can be deleted between two deliveries of one capture.~~ [+(`automaticCancelledBookingRefundTaskReasons`).+] | Dropped "because a booking can be deleted between two deliveries of one capture": rationale (the redelivery ordering is kept in the "exactly one row" sentence). |
| 28 | The confirm route's raise matches the same set, so a webhook-written row of either kind stops it raising a duplicate `OPEN` task. | Unchanged. |
| 29 | **Every `reason` sentence is frozen once written**, because `reason` is the idempotency key: ~~rewording the deleted population's~~ [+a reworded+] sentence ~~would leave an `OPEN` task raised before a deploy unmatchable.~~ [+no longer matches rows already written.+] | Reason clause restored in this round in other words: "because `reason` is the idempotency key: a reworded sentence no longer matches rows already written". The old example ("rewording the deleted population's sentence would leave an `OPEN` task raised before a deploy unmatchable") is one case of it. |
| 30 | The merely-cancelled population has its own sentence (`cancelledBookingModificationRefundReason`) rather than a generalised one, and each row stores the sentence true when it was written. | Unchanged. |
| 31 | **Under ~~`pg_advisory_xact_lock(1)`**, because close-or-create is a find-then-write:~~ [+`pg_advisory_xact_lock(1)`**:+] the same canonical global key the raise and `booking-cancel.ts` take when they create a `ManualRefundTask`, and nothing else, held across an `updateMany`, a `findFirst` and at most one `create`. | Dropped "because close-or-create is a find-then-write": rationale. |
| 32 | No provider call happens inside it. | Unchanged. |
| 33 | **Budgeted `{ maxWait: 5_000, timeout: 10_000 }`**: not Prisma's 2s/5s default, against which the advisory wait counts while `assignBedRange` holds `lock(1)` for up to 30s, and not that 30s admin precedent, which Stripe's delivery timeout rules out for a webhook. | Unchanged. The bar on Prisma's 2s/5s default and on the 30s admin precedent was cut in the first draft and is restored in this round. |
| 34 | It is the `lock(1)` cohort's only webhook-triggered participant, recorded as such in `docs/CONCURRENCY_AND_LOCKING.md`. | Unchanged. |
| 35 | Changing either number is a decision about which failure the club prefers, not a tuning detail. | Unchanged. |
| 36 | **Never flips an existing row. | Unchanged. |
| 37 | A non-`OPEN` row — this writer's, an operator's dismissal, or `COMPLETED` by a human hand-back — is left exactly as it is, not re-dated, re-noted or duplicated. | Unchanged. |
| 38 | **One notification per event; do not build a second. | Unchanged. |
| 39 | The epilogue sends one of three: the auto-refund alert, ~~which the change-payment handler has always sent,~~ naming the member, the stay, the amount, the payment intent, that the capture was auto-refunded and that the supplementary Xero invoice was not ~~released, and which since~~ [+released (since+] #2773 the primary handler sends [+it+] in place of the generic muteable ~~mail;~~ [+mail);+] the withheld-refund alert when `INV-ADDPAY-039`'s fence fires, which returns before the ordinary path; or the possible-double-payment alert when a hand-completion is found after the refund. | Dropped "which the change-payment handler has always sent": history. |
| 40 | Two exceptions (#4149): a lost record re-sends the ordinary alert (#2761: a duplicate, never a silence), and a hand-completion found only later raises the double-payment alert after it, once. | Unchanged. |
| 41 | Read `INV-ADDPAY-038` before adding an alert. | Unchanged. |
| 42 | No pending count reaches these rows (every one counts `status: "OPEN"`), and #2761's owner decision left badges and the digest alone. | Unchanged. |
| 43 | **The surface:** | Unchanged. |
| 44 | **`/admin/payments` renders the rows** as a read-only card beneath the hand-back queue, **even when no `OPEN` task exists**, bounded by `completedAt` to `AUTOMATIC_REFUND_NOTICE_WINDOW_DAYS`. | Unchanged. |
| 45 | Its copy says it covers every automatic refund of a late payment from the last thirty days, **names the hand-resolved exception in one clause**, and names the audit entry as the permanent record beyond that window. | Unchanged. |
| 46 | It must not claim more, and must not claim less: neither #2750's "this card does not catch every one" nor a booking-change scoping returns. | Unchanged. |
| 47 | **It groups the two populations, deleted first**, each group saying which it is and what to do. | Unchanged. |
| 48 | No row carries a **View booking** ~~link (a deleted booking's page is Full-Admin-only, a cancelled one's needs `bookings:view`, the card needs `finance:view`);~~ [+link;+] identifiers are printed as text, and **widening who may open a deleted booking is not an acceptable fix** without its own owner decision. | Dropped "(a deleted booking's page is Full-Admin-only, a cancelled one's needs `bookings:view`, the card needs `finance:view`)": rationale (the permissions are defined where those pages are gated). |
| 49 | **Which rows qualify is defined once**, in `automaticallyRefundedManualRefundTaskFilter`, which every reader uses rather than restating it. | Unchanged. |
| 50 | It requires **both** the automatic close's note prefix **and** `completedByMemberId: null`, neither redundant: `ManualRefundTask.completedBy` is `onDelete: SetNull`, so the null check alone would admit a deleted member's hand dismissal, and the note alone a future writer of that note with an actor. | Kept: "It requires both ... neither redundant." Dropped "`ManualRefundTask.completedBy` is `onDelete: SetNull`, so the null check alone would admit a deleted member's hand dismissal, and the note alone a future writer of that note with an actor": rationale. |
| 51 | **The note prefix is stored data. | Unchanged. |
| 52 | Writer and reader share the constant, and `deleted-booking-refund-visibility.test.ts` pins its exact bytes as a golden string. | Unchanged. |
| 53 | Changing them needs a migration that rewrites the stored notes (or a reader that also accepts the old prefix), in the same commit. | Unchanged. |
| 54 | **A failed read never reads as a clean slate. | Unchanged. |
| 55 | The notices query is caught on its own, so it cannot reject the batch carrying the `OPEN` hand-back queue; the route answers `autoRefundedUnavailable: true` beside the empty list, and the surface prints a could-not-look line for that and for a whole failed load. | Unchanged. |
| 56 | **No controls. | Unchanged. |
| 57 | There is no decision left, and "Mark paid back" would write a second refund allocation. | Rationale (the "No controls" rule is kept). |
| 58 | The copy names the one task that may remain: if the **deletion** was the mistake, the booking is made again and the member charged again, because the refund has already gone out. | Unchanged. |
| 59 | **The refund is NOT gated by default. | Unchanged. |
| 60 | Visibility was added instead, because the money returning is the safe direction when nobody is watching. | Rationale. |
| 61 | ~~**Do~~ [+Do+] not gate it as a side effect of work in this area. | Same. |
| 62 | The one gate is the club's own choice: owner decision 26 Sep 2026 ([#3639](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/3639#issuecomment-5845224249)) made treasurer approval a club setting, off by default, stated in `INV-PAY-106`. | Unchanged. |
| 63 | History, measurements and rejected alternatives: #2750, #2760 and #2773 (and #2774, #4149). | Unchanged. |

New sentences (each carries meaning listed above, in other words):

- **Already `DISMISSED`, never `OPEN` and never `COMPLETED`.
- It requires **both** the automatic close's note prefix **and** `completedByMemberId: null`, neither redundant.

## INV-ADDPAY-038

40 sentences before, 27 after; 14 unchanged word for word.

| # | Old sentence | Now |
| --- | --- | --- |
| 1 | **The alert for an automatically refunded late capture says what actually happened, cannot be muted, and stays the only notification for the event** (#2761, owner decision 10 Aug 2026, taken deliberately over the recommended badge option; extended to both handlers by #2773 — an orchestrator decision the owner has not ruled on; see the authority line under `INV-ADDPAY-039`). | Unchanged. |
| 2 | Same scope as ~~`INV-ADDPAY-037` and for the same reason:~~ [+`INV-ADDPAY-037`:+] **both** late-capture handlers send this ~~mail since #2773,~~ [+mail,+] and the muteable generic `sendAdminPaymentFailureAlert` ~~the primary handler used to send — switchable off per admin in Notification Recipients and club-wide in Delivery Rules, for an automatic money movement —~~ is gone from ~~that~~ [+the primary handler's+] path. | Dropped "and for the same reason", "since #2773" and "the primary handler used to send, switchable off per admin in Notification Recipients and club-wide in Delivery Rules, for an automatic money movement": history and rationale. |
| 3 | **IT NAMES WHICH PAYMENT, NOT ONLY WHICH POPULATION, AND THAT IS NOT COSMETIC.** #2761's copy hard-coded "a booking-change payment" and "the supplementary Xero invoice for the change was not released". | Kept as "**It names which payment, not only which population.**" Dropped "AND THAT IS NOT COSMETIC" and #2761's hard-coded copy: history. |
| 4 | ~~Neither is true of a~~ [+A+] booking's own ~~payment: there is~~ [+payment has+] no supplementary ~~invoice at all on~~ [+invoice;+] that ~~path, which~~ [+path+] credit-notes the booking's own invoice when one exists. | Same fact, shorter. |
| 5 | Reusing the mail unchanged would therefore have been the very defect #2761 was filed about — a notice that misdescribes the event — arriving through the back door. | Rationale. |
| 6 | The capture-kind sentence is composed once (`lateCaptureAutoRefundLeadParagraph`) and shared by the hand-built HTML and the REQUIRED `{{lateCaptureLeadNote}}` token, so an admin's saved default cannot describe a different capture, or a different Xero consequence, from the mail. | Unchanged. |
| 7 | `INV-ADDPAY-037` put the durable record on a screen; nothing pulled an operator to that screen, and the one thing that fired at the moment it happened was weaker than it looked. | History. |
| 8 | It went out as `sendAdminPaymentFailureAlert`: subject "Payment Failed", gated on the per-member `adminPaymentFailure` preference, with a recipient set that could be empty. | History. |
| 9 | Nothing failed on either path — a payment was captured after the booking had gone and the money went straight back — so the subject misdescribed the event, which is how it got triaged as noise. | History. |
| 10 | The primary handler kept sending exactly that mail until #2773. | History. |
| 11 | Four obligations: | Unchanged. |
| 12 | **Its own template and subject, naming the money movement and which population it was. | Unchanged. |
| 13 | `admin-late-capture-auto-refund`, subject "Payment refunded automatically — booking already deleted: <member>" or "… — booking already cancelled: <member>". | Unchanged. |
| 14 | Both populations, because #2760 widened what fires it, and they need different follow-up: a deleted booking may have been deleted by mistake, in which case remaking it means charging the member again, while a merely cancelled one is normally the expected outcome and needs nothing. | Rationale. |
| 15 | The distinguishing sentence is composed once (`lateCaptureAutoRefundOutcomeParagraph`) and shared by the hand-built HTML and the `{{refundOutcomeNote}}` token, so an admin's saved default cannot describe a different population from the mail. | Unchanged. |
| 16 | `{{bookingStateLabel}}` and `{{refundOutcomeNote}}` are both REQUIRED tokens: an override that drops either leaves an operator unable to tell the two cases apart. | Kept: both tokens are REQUIRED. Dropped "an override that drops either leaves an operator unable to tell the two cases apart": rationale. |
| 17 | **Its own registry entry, not a variant of `admin-payment-failure`. | Kept; joined to the next sentence. |
| 18 | ~~Sharing the key would let~~ [+**Its own registry entry, not a variant of `admin-payment-failure`**, so+] an ~~admin's~~ override of the routine payment-failure wording [+cannot+] rewrite this ~~notice,~~ [+notice+] and ~~would put both under one~~ [+the two never share a+] delivery switch. | Same consequence, stated as the rule. |
| 19 | Same reasoning as `admin-booking-request-hold-cancelled` and `admin-split-settlement-cancelled`. | Rationale. |
| 20 | **Delivery is not opt-in, on either mute vector. | Unchanged. |
| 21 | The template is in `LOCKED_DELIVERY_TEMPLATE_NAMES`, so `/admin/notification-delivery-policies` refuses to change its mode; and it ships through `sendUnmuteableAdminAlert`, which reads no per-member notification preference and does not consult the club-wide policy row at ~~all (the lock is enforced on write, not on read, so reading it would leave one more way to silence an automatic money movement — the fail-closed withhold alert in `email/core.ts` takes the same direct route).~~ [+all.+] | Dropped the parenthesis ("the lock is enforced on write, not on read ... the fail-closed withhold alert in `email/core.ts` takes the same direct route"): rationale. |
| 22 | The permission matrix still decides the audience: whoever can EDIT finance. | Unchanged. |
| 23 | That is who the club made responsible, not a mute. | Rationale. |
| 24 | **The recipient set cannot be silently empty:** no finance editors falls back to Support & System editors, and no admins at all falls back to the club's support address, with a warning logged whenever it falls past the first step and the existing undeliverable escalation recorded when not one recipient received it. | Unchanged. |
| 25 | **The last rung must resolve the club's OWN address, not the bootstrap ~~literal.~~ [+literal:** `EmailMessageSetting.supportEmail` through `loadEmailMessageSettings` (stored setting first, then `config/club.json`), never `CLUB_SUPPORT_EMAIL` (`SAFE_DEFAULT_CONFIG.supportEmail`, the unconfigured-club literal, which bounces after reporting `sent`).+] | Same; the next two old sentences are folded in. |
| 26 | It reads `EmailMessageSetting.supportEmail` through `loadEmailMessageSettings` — the same DB-first resolution every other outbound mail uses, so it is whatever an admin typed into `/admin/email-messages`, and `config/club.json`'s address when nothing is stored. | Kept in the sentence above (`EmailMessageSetting.supportEmail` through `loadEmailMessageSettings`, stored setting first, then `config/club.json`). Dropped "the same DB-first resolution every other outbound mail uses": rationale. |
| 27 | It is deliberately **not** `CLUB_SUPPORT_EMAIL`: that constant is `SAFE_DEFAULT_CONFIG.supportEmail`, the frozen unconfigured-club literal `support@example.org`, which SES accepts and bounces asynchronously — `sendEmail` would report `sent`, the undeliverable escalation would never fire, the `EmailLog` row would say SENT, and the alert would vanish in exactly the state the fallback exists for (while feeding hard bounces into the club's sender reputation). | Kept in the sentence above ("never `CLUB_SUPPORT_EMAIL` ... the unconfigured-club literal, which bounces after reporting `sent`"). Dropped the literal address and the chain of consequences: rationale. |
| 28 | A recipient that cannot receive mail is a silently empty recipient set with an extra step. | Rationale. |
| 29 | The literal survives only as the guard against a blank setting and a settings read that throws. | Unchanged. |
| 30 | **A declared widening, not an accident:** step 2 resolves `support: ~~edit`, a different area from the one that owns the alert.~~ [+edit`.+] | Dropped "a different area from the one that owns the alert": rationale. |
| 31 | For the built-in roles that is the Full Admins, but ~~the state this fallback exists for is~~ [+in+] a club with a custom role set and no finance editor ~~— and there~~ a tech-support editor with no finance access receives ~~a~~ [+the full+] body ~~carrying the~~ [+(the+] member's name, stay dates, refunded amount, booking id and Stripe payment-intent ~~id.~~ [+id).+] | "For the built-in roles that is the Full Admins" was cut in the first draft and is a fact restored in this round. Dropped "the state this fallback exists for is": wording. |
| 32 | That is accepted deliberately: reaching somebody in a degraded state beats reaching nobody, the step is logged, and the club chose the role set. | Kept: "That is accepted deliberately". Dropped the reasons: rationale. |
| 33 | It is recorded here and in `docs/guides/notification-recipients.md` so it is a decision on the record rather than a surprise. | Kept: "recorded in `docs/guides/notification-recipients.md`". Dropped "so it is a decision on the record rather than a surprise": rationale. |
| 34 | Narrowing the fallback body instead — naming no member and no amount — stays available if a club objects. | Rejected alternative (rationale). |
| 35 | **Still exactly one notification, and no badge or digest changed. | Unchanged. |
| 36 | This replaced the previous mail on both paths; it did not join it. | Unchanged. |
| 37 | `AdminPendingCounts` and the count fixtures are untouched by design, and the digest keeps its explicit template ~~allowlist —~~ [+allowlist,+] so these events ~~no longer land~~ [+are not+] in its "Payment Failures" ~~count (nothing failed).~~ [+count.+] | Dropped "(nothing failed)": rationale. |
| 38 | The webhook still sends it fire-and-forget with a `.catch` that only ~~logs, because webhooks stay non-blocking and~~ [+logs;+] the durable record is the row plus the audit entry. | Dropped "because webhooks stay non-blocking": rationale. |
| 39 | **The `INV-ADDPAY-039` alert REPLACES this one when it fires. | Unchanged. |
| 40 | A capture HELD for a treasurer (`INV-PAY-106`) sends its own `admin-late-capture-held` alert instead, ONCE per payment (claim-guarded). | Unchanged. |

New sentences (each carries meaning listed above, in other words):

- **It names which payment, not only which population.
- `{{bookingStateLabel}}` and `{{refundOutcomeNote}}` are both REQUIRED tokens.
- That is accepted deliberately and recorded in `docs/guides/notification-recipients.md`.
- History, measurements and rejected alternatives: #2761 (and #2773).

## INV-ADDPAY-039

39 sentences before, 37 after; 25 unchanged word for word.

| # | Old sentence | Now |
| --- | --- | --- |
| 1 | **A late capture an operator has already paid back by hand is never refunded a second time. | Unchanged. |
| 2 | Before refunding, the handler looks for a `ManualRefundTask` for this `bookingId + paymentId` and this payment intent's `reason` set whose status is `COMPLETED`. | Unchanged. |
| 3 | If one exists the refund is **withheld**, a `critical` audit row is written and the club is told the money did **not** go out, so a person reconciles it (#2774 D2). | Unchanged. |
| 4 | **WHO DECIDED THIS — THE ORCHESTRATOR, NOT THE OWNER. | Unchanged. |
| 5 | This is the authority line every #2773 / #2774 citation in the tree points at. | Unchanged. |
| 6 | Every direction attributed to **#2773** or **#2774** anywhere in this repository — this rule, `INV-ADDPAY-037`'s lifted scoping clause and its `DISMISSED` carve-out (#2774 D1), and `INV-ADDPAY-038`'s extension to both handlers — was chosen by the **orchestrator**, taking each issue's own **Recommended** option under the owner's standing instruction to work the backlog down. | Unchanged. |
| 7 | **The owner has not ruled on #2773 or #2774. | Unchanged. |
| 8 | Cite it as an orchestrator decision: attributing #2773 or #2774 to the owner is false, as the first version of this branch did in eighteen places (#2713). | Unchanged. |
| 9 | The #2760 and #2761 citations, dated 10 Aug 2026, are real owner decisions; check the thread before repeating or removing any citation of this kind: deleting a true one is as damaging as inventing a false one. | Unchanged. |
| 10 | **It is reversible.** #2774 D2 (this rule) is one read, `findCompletedHandBackForLateCapture`: drop the call and the refund goes out as before, with nothing to migrate. #2774 D1 is the `DISMISSED` branch of `recordAutomaticCancelledBookingRefundTask`. #2773 is the `captureKind` argument threaded from the primary handler; its `reason` sentences stay frozen, so a reversal stops writing them rather than editing them. | Unchanged. |
| 11 | **#2774 D2 is the one to put to the owner first**; the fence ships ahead of that answer because refunding a member twice is the worse failure while the question is open. | Unchanged. |
| 12 | ~~**Why `COMPLETED`~~ [+**`COMPLETED`+] means paid. | Wording only. |
| 13 | `resolveManualRefundTask` writes `applyLocalRefundAllocation` on, and only on, the `COMPLETED` resolution, so ~~a `COMPLETED` row means the club has already paid the member out of its own funds, and~~ Stripe's refund on top ~~is~~ [+would be+] a **second payment for one capture**. | Dropped "a `COMPLETED` row means the club has already paid the member out of its own funds": rationale (the allocation write is the kept fact). |
| 14 | **It is not the gating `INV-ADDPAY-037` rules out. | Kept, joined to the next sentence. |
| 15 | ~~It withholds a **second copy** of a refund~~ [+This is not+] the ~~member has already had;~~ [+gating `INV-ADDPAY-037` rules out:+] nothing the member is owed is held back, and the amount, timing and decision of every refund that still happens are untouched. | Dropped "It withholds a second copy of a refund the member has already had": rationale. |
| 16 | **`COMPLETED` and nothing else may block. | Unchanged. |
| 17 | ~~A~~ [+Never simplify the check to "any non-`OPEN` row": a+] `DISMISSED` row writes no allocation, so fencing on it would leave the club holding the member's captured ~~funds; never simplify~~ [+funds, and an `OPEN` row is+] the ~~check to "any non-`OPEN` row".~~ [+confirm route's unanswered question, which the refund answers.+] | Same. "so fencing on it would leave the club holding the member's captured funds" was cut in the first draft and is a fact restored in this round. |
| 18 | An `OPEN` row is the confirm route's unanswered question, and the refund is the answer. | Kept, joined to the sentence above. |
| 19 | **Keyed on this capture. | Unchanged. |
| 20 | The fence matches only rows carrying one of this payment intent's four `reason` sentences, so `booking-cancel.ts`'s own task on the same booking and payment ~~(the cancellation policy's share of a CASH-settled booking's original payment)~~ cannot refuse a late capture's refund. | Dropped "(the cancellation policy's share of a CASH-settled booking's original payment)": rationale. |
| 21 | **A fence that cannot answer gives neither answer. | Unchanged. |
| 22 | The read is **not** wrapped in a catch: the rejection propagates, the handler's outer catch answers 500, the processed-event marker is cleared, and Stripe redelivers against the same idempotent refund keys, so a redelivery reaching a working database refunds exactly once. | Unchanged. |
| 23 | The fence sits BEFORE the ~~refund, because afterwards no check can help,~~ [+refund+] and AFTER the capture is ~~recorded, so withholding the refund never loses the record that Stripe holds the money.~~ [+recorded.+] | Dropped "because afterwards no check can help" and "so withholding the refund never loses the record that Stripe holds the money": rationale. |
| 24 | **What the fence does not close. | Unchanged. |
| 25 | A hand-completion committing after the fence read but during the Stripe refund is not caught: `resolveManualRefundTask` takes no advisory lock for this kind, and ~~holding~~ `pg_advisory_xact_lock(1)` [+is never held+] across a provider round trip ~~is forbidden~~ (`docs/CONCURRENCY_AND_LOCKING.md`). | Same rule, from "is forbidden" to "is never held". |
| 26 | It is **detected**: the record writer re-reads the row under the lock and returns `existingStatus: COMPLETED`, and the caller escalates to a `critical` `booking.payment.late_capture_double_refund_suspected` audit row and an alert saying the member may have been paid twice. | Unchanged. |
| 27 | **The audit row and the alert both say which way the money went.** | Unchanged. |
| 28 | The fenced path writes `booking.payment.late_capture_refund_withheld` (`severity: "critical"`, `outcome: ~~"blocked"`: a guard refused an action),~~ [+"blocked"`),+] carrying the capture's amount, the hand-back task's id and amount, who completed it and when, and `refundSent: false` in the row. | Dropped "a guard refused an action": rationale. |
| 29 | It must NOT write `booking.payment.refunded_after_cancellation`, the [+automatic refund's+] permanent ~~record of an automatic refund named by the finance card and `docs/guides/payments.md`.~~ [+record.+] | Dropped "named by the finance card and `docs/guides/payments.md`": rationale. |
| 30 | The detected path writes `booking.payment.late_capture_double_refund_suspected` with `refundSent: true`. | Unchanged. |
| 31 | The alert is `admin-late-capture-hand-back-conflict`, its own registry entry and template with two subjects — "Automatic refund withheld — already paid back by hand" and "Payment may have been refunded TWICE — reconcile" — and NOT a flag on ~~`admin-late-capture-auto-refund`, whose body asserts the money went back.~~ [+`admin-late-capture-auto-refund`.+] | Dropped "whose body asserts the money went back": rationale. |
| 32 | It is delivery-locked and unmuteable, as in `INV-ADDPAY-038`. | Unchanged. |
| 33 | **The direction survives an admin's subject ~~override**, which replaces the computed subject whole:~~ [+override**:+] it rides as the `{{handBackConflictLabel}}` token, and saved copy is refused if it **drops** that token (`REQUIRED_SUBJECT_TEMPLATE_TOKENS`) **or states a direction beside it** (`FORBIDDEN_SUBJECT_PHRASES`, derived from the sender's own two labels). | Dropped "which replaces the computed subject whole": rationale. |
| 34 | Both checks are required. | Unchanged. |
| 35 | A free-text subject is not claimed paraphrase-proof; the guarantee is the BODY, which states the direction in its heading, its alert box, its required `{{handBackConflictNote}}` paragraph and an explicit "Automatic refund sent: Yes / No" row. | Unchanged. |
| 36 | **No row is written and no partial top-up is refunded on the fenced path. | Unchanged. |
| 37 | The operator's `COMPLETED` row is the record of that capture. | Unchanged. |
| 38 | The hand-back's amount is carried into the audit row and the mail, but nothing computes or sends a ~~difference: that would be a new money decision needing~~ [+difference without+] its own owner decision. | Same rule: "without its own owner decision". |
| 39 | History, measurements and rejected alternatives: #2774 (and #2773, #2713). | Unchanged. |
