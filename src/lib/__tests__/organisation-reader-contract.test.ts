import { readFileSync } from "node:fs";
import { join } from "node:path";

import { Prisma } from "@prisma/client";
import { describe, expect, it } from "vitest";

import {
  relativeSource,
  sourceFiles,
} from "@/lib/__tests__/support/booking-guest-night-writer-scan";
import { CENSUS_TIMEOUT_MS } from "@/test/census-timeout";

/**
 * WHO READS A SCHOOL'S ORGANISATION RECORD — programme #2912, stages 1 and 2.
 *
 * THIS FILE REPLACES `organisation-record-inert-contract.test.ts`, and the
 * replacement is deliberate rather than incidental. Stage 1 (#3366) shipped
 * that file to prove its own claim of inertness: the records exist, are
 * reachable, and NOTHING in the tree reads them. That claim was true for exactly
 * one release. Stage 2 (#3367) is the release where things start to read them,
 * so a test asserting "zero readers" had to go — but deleting it would have
 * traded a real guarantee for nothing.
 *
 * The property worth keeping was never "zero readers". It was **the readers are
 * the ones somebody decided on**, and that survives the change: the allowlist
 * below is now stage 2's deliberate reader set, each entry carrying the part it
 * plays, still asserted with `toEqual` against an exact list. An unplanned
 * reader — stage 3's sweep arriving early, or an unrelated lane reaching for the
 * link — still fails here and still has to be argued for.
 *
 * Three things are pinned, and each answers one of the two issues' criteria.
 *
 *  1. THE RECORDS EXIST AND ARE REACHABLE. `Organisation` and
 *     `OrganisationContact` are in the datamodel, and a booking and a booking
 *     request each carry an OPTIONAL link to an organisation. Optional is the
 *     load-bearing half: a nullable column is what lets the currently deployed
 *     release keep reading these two tables, because its inserts omit the
 *     column and a nullable column with no default accepts that. Stage 2 adds
 *     no column at all, so this section is unchanged and still true.
 *
 *  2. NO EXISTING QUERY CHANGES ITS RESULT. Every scalar column of `Booking`
 *     and `BookingRequest` is pinned against the list the PRE-STAGE schema
 *     declared, in order, read out of a Prisma client generated from
 *     `origin/epic/2725-mad` at `5c9c09882`. Drop stage 1's one added column
 *     and a default-selection read serialises BYTE FOR BYTE as it did before —
 *     asserted on the JSON, not merely on the set, so a column inserted in a
 *     way that reorders its neighbours fails here too.
 *
 *  3. THE READERS ARE EXACTLY THE DECLARED ONES, AND THEY DO THE DECLARED JOB.
 *     Every non-test source file in the tree is scanned for the identifiers this
 *     programme introduced; a hit outside the allowlist fails. And because an
 *     allowlist of readers rots into a list of files that happen to mention a
 *     word, the last section asserts what each declared file actually reads the
 *     link FOR.
 *
 * `pnpm run test:related` cannot select this file: it reads the tree from disk
 * and has no import edge to what it scans, so like the other censuses in this
 * directory it is CI-caught by design.
 */

const REPO = process.cwd();
const SCHEMA = readFileSync(join(REPO, "prisma", "schema.prisma"), "utf8");

/** The column this stage adds to each of the two existing tables. */
const ADDED_COLUMN = "organisationId";
// Columns added to BookingRequest independently of the organisation rollout,
// in schema order. Keep the original pre-stage column order proof while
// acknowledging each reviewed later field: `applyAccountCredit` (the member
// whole-lodge credit election, #4019) sits after
// `exclusivityRequested`; `pendingAdultCount` is #3413.
const LATER_REQUEST_COLUMNS = ["applyAccountCredit", "pendingAdultCount"];
// Columns added to Booking independently of the organisation rollout, in
// schema order, each reviewed: `savedCardClaimAt` is the durable saved-card
// charge claim marker (#4993, `INV-PAY-158`), nullable with no default, so a
// booking read by old code is unchanged once it is dropped. `groupPlaceSince`
// is when a group joiner came to stand where they do (ALP-1164, `INV-PAY-033`),
// on the same terms: nullable, no default. The two waitlist columns are the
// check-in first asked for and the minimum stay rule an offer was made under
// (ALP-1269, `INV-CAP-044`), on the same terms again. `adultSupervisionEvidence`
// (ALP-1353, `INV-HOST-056`) holds guest ids and nights, no names: only the officers'
// two booking lists send it on, whose readers see those nights already, and
// `OfficerOnlyBookingField` stops a booking or group route naming it.
const LATER_BOOKING_COLUMNS = [
  "savedCardClaimAt",
  "groupPlaceSince",
  "adultSupervisionEvidence",
  "waitlistRequestedCheckIn",
  "waitlistOfferMinimumStayBasis",
];

/**
 * `Booking`'s scalar columns as the PRE-STAGE schema declared them, in order.
 *
 * Not hand-typed: read out of `Prisma.dmmf` of a client generated from
 * `origin/epic/2725-mad` at `5c9c09882` — the epic's branch point, which is
 * also the pre-epic release, because the epic branch carried no migration of
 * its own when this stage was built.
 */
const PRE_STAGE_BOOKING_COLUMNS: readonly string[] = [
  "id",
  "memberId",
  "checkIn",
  "checkOut",
  "status",
  "totalPriceCents",
  "discountCents",
  "promoAdjustmentCents",
  "finalPriceCents",
  "hasNonMembers",
  "cancelIfGuestsBumped",
  "nonMemberHoldUntil",
  "parentBookingId",
  "organiserSettled",
  "draftExpiresAt",
  "notes",
  "expectedArrivalTime",
  "requestedRoomId",
  "preArrivalReminderSentAt",
  "createdById",
  "requiresAdminReview",
  "adminReviewReason",
  "memberReviewJustification",
  "adminReviewStatus",
  "adminReviewNotes",
  "adminReviewedById",
  "adminReviewedAt",
  "adultMemberHostingReview",
  "adultMemberHostingReviewStatus",
  "adultMemberHostingReviewReason",
  "adultMemberHostingReviewedById",
  "adultMemberHostingReviewedAt",
  "waitlistPosition",
  "waitlistOfferedAt",
  "waitlistOfferExpiresAt",
  "waitlistOfferedLodgeId",
  "waitlistOfferedPriceCents",
  "deletedAt",
  "deletedById",
  "deletedReason",
  "lodgeId",
  "adminCapacityHoldAt",
  "adminCapacityHoldByMemberId",
  "capacityOverriddenAt",
  "capacityOverriddenByMemberId",
  "wholeLodgeHold",
  "wholeLodgeHoldAt",
  "wholeLodgeHoldByMemberId",
  "noEmails",
  "noEmailsAt",
  "noEmailsByMemberId",
  "creditElectionCents",
  "otherLodgeId",
  "createdAt",
  "updatedAt",
];

/** `BookingRequest`'s scalar columns at the same ref, on the same footing. */
const PRE_STAGE_BOOKING_REQUEST_COLUMNS: readonly string[] = [
  "id",
  "type",
  "status",
  "contactFirstName",
  "contactLastName",
  "contactEmail",
  "contactPhone",
  "checkIn",
  "checkOut",
  "guests",
  "message",
  "exclusivityRequested",
  "requestedByMemberId",
  "schoolName",
  "teachers",
  "cateringPreference",
  "linkedGuestMembers",
  "lodgeId",
  "otherLodgeId",
  "indicativePriceCents",
  "priceCents",
  "verificationTokenHash",
  "verificationTokenExpiresAt",
  "verifiedAt",
  "attendeeConfirmationTokenHash",
  "attendeeConfirmationTokenExpiresAt",
  "attendeeConfirmationLastSentAt",
  "attendeesConfirmedAt",
  "pricedByMemberId",
  "pricedAt",
  "reviewedByMemberId",
  "reviewedAt",
  "declineReason",
  "convertedBookingId",
  "convertedMemberId",
  "heldBookingId",
  "acceptedQuoteId",
  "acceptedQuoteOptionId",
  "acceptedQuoteSnapshot",
  "acceptedPriceCents",
  "acceptedAt",
  "responseMessage",
  "responseMessageAt",
  "createdAt",
  "updatedAt",
  "version",
];

type DmmfField = {
  name: string;
  kind: string;
  type: string;
  relationName?: string;
};
type DmmfModel = { name: string; fields: DmmfField[] };

const MODELS = Prisma.dmmf.datamodel.models as unknown as DmmfModel[];

function model(name: string): DmmfModel {
  const found = MODELS.find((m) => m.name === name);
  if (!found) throw new Error(`#3366: the datamodel has no model ${name}.`);
  return found;
}

/** Scalar and enum columns, in declaration order — what a default read returns. */
function columns(name: string): string[] {
  return model(name)
    .fields.filter((f) => !f.relationName)
    .map((f) => f.name);
}

/** The text of one model block, for what the trimmed runtime DMMF cannot answer. */
function modelBlock(name: string): string {
  const start = SCHEMA.indexOf(`\nmodel ${name} {`);
  if (start < 0) {
    throw new Error(`#3366: prisma/schema.prisma has no model ${name}.`);
  }
  const end = SCHEMA.indexOf("\n}\n", start);
  return SCHEMA.slice(start, end);
}

/**
 * The declared type token of one field: `String`, `String?`, `Organisation?`.
 * The runtime DMMF is trimmed to name/kind/type, so optionality is read off the
 * schema itself rather than assumed.
 */
function declaredType(modelName: string, field: string): string {
  for (const line of modelBlock(modelName).split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith(`${field} `)) continue;
    const token = trimmed.slice(field.length).trim().split(/[\s@]/)[0];
    if (token) return token;
  }
  throw new Error(`#3366: ${modelName}.${field} is not declared in the schema.`);
}

/** The values of one enum, read from the schema text. */
function enumValues(name: string): string[] {
  const start = SCHEMA.indexOf(`\nenum ${name} {`);
  if (start < 0) {
    throw new Error(`#3366: prisma/schema.prisma has no enum ${name}.`);
  }
  const end = SCHEMA.indexOf("\n}\n", start);
  return SCHEMA.slice(start, end)
    .split("\n")
    .slice(1)
    .map((line) => line.trim())
    .filter((line) => /^[A-Z][A-Z0-9_]*$/.test(line));
}

/**
 * A representative default-selection row: one deterministic placeholder per
 * column, in the order a client returns them. Comparing two of these compares
 * the bytes a read serialises to, key order included.
 */
function representativeRow(cols: readonly string[]): string {
  const row: Record<string, string> = {};
  for (const c of cols) row[c] = `<${c}>`;
  return JSON.stringify(row);
}

describe("#3366: the organisation records exist and are reachable", () => {
  it("declares both new models", () => {
    expect(model("Organisation").name).toBe("Organisation");
    expect(model("OrganisationContact").name).toBe("OrganisationContact");
  });

  it("gives the organisation its OWN durable Xero customer link", () => {
    expect(columns("Organisation")).toContain("xeroContactId");
    expect(declaredType("Organisation", "xeroContactId")).toBe("String?");
    expect(modelBlock("Organisation")).toContain("@unique");
  });

  it("joins people to an organisation without overloading Member.role", () => {
    const contact = model("OrganisationContact");
    expect(contact.fields.find((f) => f.name === "memberId")?.kind).toBe("scalar");
    expect(contact.fields.find((f) => f.name === "role")?.type).toBe(
      "OrganisationContactRole",
    );

    // The two existing role vocabularies are untouched by this stage. Retiring
    // the school-as-person path is stage 4 (#3369), and an enum value can only
    // be REMOVED in a release after the epic merges, because nothing drains
    // inside one deploy — so both values must still be here. Read from the
    // SCHEMA TEXT rather than the runtime DMMF, and the reason is measured:
    // the DMMF this client ships is trimmed and reports `datamodel.enums` as
    // an EMPTY list. A `toContain` over it would therefore FAIL loudly, not
    // pass vacuously — only a `.some()`-shaped assertion would pass vacuously
    // — but either way that DMMF cannot answer the question. The same trimming
    // is why `declaredType()` above reads optionality off the schema: the
    // shipped field shape carries no `isRequired` and no `isList` either.
    expect(enumValues("Role")).toContain("SCHOOL");
    expect(enumValues("AccessRole")).toContain("ORG");
  });

  it("reaches an organisation from a booking and from a booking request, optionally", () => {
    for (const owner of ["Booking", "BookingRequest"]) {
      expect(model(owner).fields.find((f) => f.name === "organisation")?.type).toBe(
        "Organisation",
      );
      // OPTIONAL is the whole compatibility argument: the draining colour's
      // inserts omit this column, and a nullable column with no default takes
      // that without complaint.
      expect(declaredType(owner, "organisation")).toBe("Organisation?");
      expect(declaredType(owner, ADDED_COLUMN)).toBe("String?");
    }
  });

  it("makes Booking.memberId OPTIONAL — stage 4 (#3369) is where that happened", () => {
    // Stage 1 asserted the opposite, and said in as many words which stage
    // would change it. This is that stage, so the assertion is inverted rather
    // than deleted: what it guards is that the column's optionality is a
    // decision somebody took, not something that drifted.
    expect(declaredType("Booking", "memberId")).toBe("String?");
  });
});

describe("#3366: no existing query changes its result", () => {
  it("adds only the organisation links and the reviewed later request columns", () => {
    expect(
      columns("Booking").filter((c) => !PRE_STAGE_BOOKING_COLUMNS.includes(c)),
    ).toEqual([...LATER_BOOKING_COLUMNS, ADDED_COLUMN]);
    expect(
      columns("BookingRequest").filter(
        (c) => !PRE_STAGE_BOOKING_REQUEST_COLUMNS.includes(c),
      ),
    ).toEqual([...LATER_REQUEST_COLUMNS, ADDED_COLUMN]);
  });

  it("leaves every pre-stage Booking column present, in the same order", () => {
    expect(columns("Booking").filter((c) => c !== ADDED_COLUMN && !LATER_BOOKING_COLUMNS.includes(c))).toEqual(
      PRE_STAGE_BOOKING_COLUMNS,
    );
  });

  it("leaves every pre-stage BookingRequest column present, in the same order", () => {
    expect(columns("BookingRequest").filter((c) => c !== ADDED_COLUMN && !LATER_REQUEST_COLUMNS.includes(c))).toEqual(
      PRE_STAGE_BOOKING_REQUEST_COLUMNS,
    );
  });

  it("serialises a booking read BYTE FOR BYTE as before, once the new column is dropped", () => {
    expect(
      representativeRow(columns("Booking").filter((c) => c !== ADDED_COLUMN && !LATER_BOOKING_COLUMNS.includes(c))),
    ).toBe(representativeRow(PRE_STAGE_BOOKING_COLUMNS));
    expect(
      representativeRow(columns("BookingRequest").filter((c) => c !== ADDED_COLUMN && !LATER_REQUEST_COLUMNS.includes(c))),
    ).toBe(representativeRow(PRE_STAGE_BOOKING_REQUEST_COLUMNS));
  });

  it("FAILS when a column moves rather than being appended (fixture proof)", () => {
    // The byte comparison above is only worth running because key ORDER can
    // move. Moving one column must not compare equal, or that assertion would
    // pass for any placement at all.
    const shuffled = [...PRE_STAGE_BOOKING_COLUMNS];
    shuffled.unshift(...shuffled.splice(3, 1));
    expect(representativeRow(shuffled)).not.toBe(
      representativeRow(PRE_STAGE_BOOKING_COLUMNS),
    );
  });
});


/**
 * THE READERS, AND WHAT STAGE 4 (#3369) DID TO THIS CENSUS.
 *
 * Read the stage-2 note below first; it explains why an exact allowlist existed
 * at all. Stage 4 is the arrival it anticipated — "an unplanned reader arriving
 * in stage 3's sweep, or in an unrelated lane, still fails here and still has to
 * be argued for". This is the argument.
 *
 * **A booking's owner cannot be read without the organisation.** `bookingOwner()`
 * projects a school into person shape, and it can only do that from a school it
 * was given — so every query that renders an owner selects
 * `organisation: { select: { name, email } }` beside its `member`. That is not a
 * reader of the organisation in the sense this census was built to police; it is
 * the accessor's INPUT, and it arrives in a hundred files by design.
 *
 * So the rule is narrowed rather than abandoned, and it keeps its teeth exactly
 * where they were sharp:
 *
 * - **The plain owner SELECTION is exempt** — `organisation: { select: { name:
 *   true, email: true } }` and the type-position spelling of the same thing.
 *   It decides nothing; `INV-SSOT-005`'s own census is what keeps those reads
 *   going through the accessor.
 * - **Everything else still has to be declared**: a delegate reach for an
 *   organisation record, the `OrganisationContact` model, the `OrganisationKind`
 *   enum, a write of `organisationId`, and any select of the organisation that
 *   asks for more than the owner projection needs. Those are the files that
 *   DECIDE something about a school, and that set is still small and still
 *   argued for.
 *
 * THE READERS, and why this replaced an inertness test rather than deleting it.
 *
 * Stage 1 (#3366) shipped `organisation-record-inert-contract.test.ts`, whose
 * third section proved that NOTHING in the tree read or wrote the organisation
 * link. That claim was true for exactly one release, and #3367 is the release
 * where things start to read it — so the test had to change. Deleting the
 * section would have traded a real guarantee for nothing, because the property
 * worth keeping was never "zero readers": it was **the readers are the ones
 * somebody decided on**.
 *
 * So the section is REPLACED, not removed. The allowlist below is now the set of
 * readers and writers stage 2 deliberately adds, each with the role it plays,
 * and the assertion is still `toEqual` against an exact list. An unplanned
 * reader arriving in stage 3's sweep, or in an unrelated lane, still fails here
 * and still has to be argued for — which is the whole value the stage-1 census
 * had.
 *
 * `pnpm run test:related` cannot select this file: it reads the tree from disk
 * and has no import edge to what it scans, so like the other censuses in this
 * directory it is CI-caught by design.
 */
const DECLARED_FILES: Record<string, string> = {
  // ALP-721: the payments list's AI app shape names the owner by name only,
  // as the screen does; it reads nothing and decides nothing about a school.
  "src/lib/connection-shapes/finance-payments.ts":
    "the payments list sent to an officer's AI app keeps the organisation owner's name and drops its email",
  // #4627 (Ledger M3b): the journal posts an organisation-owned booking's
  // charges to the organisation as debtor, through `bookingOwnerProviderMetadata`.
  "src/lib/member-money/internal/booking-posting.ts":
    "the booking's owner, member or organisation, read under its row lock as the receivable's debtor",
  // #4162 review (money 3): a hand-made refund credit note must be for the
  // booking's Xero contact - an organisation's own when it owns the booking.
  "src/lib/bank-refund-void-answer.ts":
    "the \"already in Xero\" check reads the owner's Xero contact (the organisation's for a school) when the payment has no invoice",
  // ---- added in stage 4 (#3369): the provider identity of a school ------
  // These DECIDE something about a school rather than merely selecting the
  // owner projection, which is why they are declared rather than exempt.
  "src/lib/stripe.ts":
    "the Stripe customer is keyed on the OWNER, so a school's is keyed on its organisation and is not re-minted per payment",
  "src/lib/payment-link-intent.ts":
    "a public payment link names the booking's owner on the customer and the intent",
  "src/app/api/payments/create-payment-intent/route.ts":
    "the same, on the signed-in payment path",
  "src/app/api/payments/create-setup-intent/route.ts":
    "the same, when a card is saved for later",
  "src/lib/reissued-ask-mint.ts":
    "an additional ask's mint resolves the owner's Stripe customer one way for the recovery replay and the door's re-issue (#3954 round 7, moved here from payment-recovery.ts)",
  "src/lib/organisation-late-cash-audit.ts":
    "the read-only list of schools' late bank transfers once reported as account credit, which only an organisation's booking could be (ALP-1111)",
  "src/lib/xero-inbound/organisation-hand-back.ts":
    "a school's bank transfer that arrives too late for its booking has no member ledger to credit, and the log line beside its hand-back task names the organisation (#3369, moved here from invoice-paid-effects.ts by ALP-1111)",
  "src/app/api/admin/bookings/search/route.ts":
    "a school's booking is found by the SCHOOL's name, which is what an officer was already typing when the invented member carried it",
  "src/lib/admin-bookings-service.ts":
    "the same question on the LIST page's own search box, which the typeahead's fix had missed: written as a member-relation filter it dropped every school booking out of the page, the pagination window and the total count together",
  "src/lib/admin-payments-service.ts":
    "the third copy of that question, on the payments search: it carried `organisation: { select: … }` beside the member filter, which is not a filter operator at all, and spelled correctly as `{ is: … }` it would have been ANDed with the member arm and matched no booking at all",

  // #4513 (Ledger M1): the journal's database-shape pins hold PostgreSQL's own
  // text of each constraint, and the debtor-kind CHECK names the column.
  "src/lib/member-money/internal/database-shape.ts":
    "pins the member-money journal's catalog definitions verbatim, so the debtor-kind CHECK's text names the organisation column; it reads no row and decides nothing about a school",

  // #4626 (Ledger M3a): a journal debtor is a member or an organisation
  // (design section 3, INV-MONEY-041), so the posting command carries the column.
  "src/lib/member-money/internal/plan.ts":
    "the posting plan's debtor is a member or an organisation, and the builder maps it onto a leg's or obligation's organisationId column; it reads no row and decides nothing about a school",
  "src/lib/member-money/internal/store.ts":
    "writes the debtor columns the plan built and checks a leg names its earlier obligation's debtor; it decides nothing about a school",
  "src/lib/member-money/internal/application-state.ts":
    "matches a source's currency and member or organisation debtor to its obligation's before applying money",
  // #5668: the nightly check reads a page of refund debts as `readMemberMoneyApplicationState` gives them, debtor included.
  "src/lib/member-money/internal/application-read.ts":
    "carries each refund debt's member or organisation debtor column as it is stored, to fill the shared ApplicationObligation shape; it decides nothing about a school",
  // #4519 (Ledger M7): the same comparison for a collection that names no booking, such as a subscription charge's.
  "src/lib/member-money/internal/member-applications.ts":
    "carries the stored member or organisation debtor columns to refuse a source whose debtor is not its obligation's; it decides nothing about a school",
  // #4516 (Ledger M4b): receipts name the booking's owner as debtor, as the doors do.
  "src/lib/member-money/internal/booking-journal-read.ts":
    "bookingOwnerDebtor maps the booking's owner, member or organisation, through bookingOwnerProviderMetadata onto the receivable's debtor; one helper for the doors and the receipts",
  "src/lib/member-money/internal/booking-receipts.ts":
    "a receipt's debtor is the booking's owner (read once, without the booking row lock), and a collection applies to the obligation of the debtor its receivable line names, member or organisation",
  "src/lib/member-money/internal/group-receipt.ts":
    "each frozen share credits its booking owner's receivable through bookingOwnerDebtor, including an organisation owner",
  "src/lib/member-money/internal/organiser-extra-receipt.ts":
    "the later invoice credits the current booking owner through bookingOwnerDebtor, without locking the booking row",
  // #4516 (Ledger M4c): a refund debt, its cash and its successor name the booking's owner as debtor, as receipts do.
  "src/lib/member-money/internal/refund-obligations.ts":
    "a refund debt's debtor is the booking's owner, member or organisation, read under the door's lock tier (booking row, or plainly for a Payment-row-only writer)",
  "src/lib/member-money/internal/refund-cash.ts":
    "an unapplied card refund names the booking's owner as debtor; an answered one names its refund debt's debtor, member or organisation",
  "src/lib/member-money/internal/refund-family.ts":
    "a refund family's live tip is the owner's: a successor carries the tip's remaining payable from its debtor to the owner, member or organisation",

  // #4457: the privacy-retention census classifies every Prisma model by name.
  "src/lib/privacy-retention-classification.ts":
    "names OrganisationContact as a key of the personal-data model inventory; it reads no row and decides nothing about a school",
  // #4915: the subject access export places every personal model and copies
  // the subject's own rows into their file.
  "src/lib/subject-access-export-coverage.ts":
    "names Organisation and OrganisationContact as keys of the export's coverage map; it reads no row and decides nothing about a school",
  "src/lib/subject-access-export-additional.ts":
    "reads the subject's own OrganisationContact rows (when added and the school's name) into their privacy access file; it decides nothing about a school",

  // ---- carried forward from stage 1, unchanged -------------------------
  "src/lib/member-merge-relations.ts":
    "the required merge classification of OrganisationContact.member (resolve)",
  "src/lib/member-merge.ts":
    "the generic keep-master resolver entry the classification above names",
  // ---- added by stage 2 (#3367) ---------------------------------------
  "src/lib/school-organisations.ts":
    "the ONE home for resolving a school's Organisation from its name",
  "src/lib/school-booking-request.ts":
    "approval: resolves or creates the Organisation under the approval " +
    "transaction's global lock, links it from the booking and the request, and " +
    "records each teacher as an OrganisationContact",
  "src/lib/organisation-xero-contacts.ts":
    "the organisation-keyed Xero contact resolve, and the decision that an " +
    "Organisation-linked booking is invoiced as the Organisation",
  "src/lib/organisation-xero-contact-persons.ts":
    "its other half: derives the people named on that contact from the " +
    "organisation's contact rows, and keeps them honest",
  "src/lib/xero-contact-home.ts":
    "INV-INT-018: the two-homes refusal, which reads the Organisation holding " +
    "a Xero contact id so a member cannot claim it as well, and the ONE " +
    "transfer that lets a school take the contact its own invented member holds",
  // ---- added by #2936 (request correction before conversion) -----------
  "src/lib/school-organisation-preview.ts":
    "the READ-ONLY half of the resolve: which record a corrected school name " +
    "would claim, and which contact people that request's teachers would " +
    "replace, so an officer confirms the consequence before it is written. It " +
    "creates nothing, and it is the ONLY new file that names the link — every " +
    "consumer downstream takes its plain-string answer instead",
  // ---- added by #2939 (bulk person-contact seeding) -------------------
  "src/lib/xero-missing-contact-seeding.ts":
    "INV-INT-022: the read-only census of unlinked person members reads the " +
    "Organisation holding a candidate Xero contact, so a member whose address " +
    "matches a school's own customer is handed back as ambiguous instead of " +
    "being pushed into the refusal the funnel would raise a moment later",
  // ---- added by stage 3 (#3368) ---------------------------------------
  "src/lib/booking-owner.ts":
    "the one-home accessor this census's own message names as stage 3: it " +
    "answers who owns a booking, and its docblock is where the decision that " +
    "an OrganisationContact role is NOT yet entitled to act on a school's " +
    "booking is written down (INV-SSOT-005)",
  // ---- added by #5245 (an officer corrects a school's email and phone) --
  "src/lib/school-organisation-contact-edit.ts":
    "the ONE writer of a school's own email and phone after creation: reads " +
    "and updates the Organisation under its Xero contact key, audits it and " +
    "queues the correction; never the name or the teachers",
  "src/lib/organisation-xero-contact-details.ts":
    "sends that correction to the school's Xero contact: reads the record " +
    "fresh at send time and picks only the email and phone, never the name",
  "src/lib/organisation-contact-details-payload.ts":
    "the leaf naming that queue type and reading its row's Organisation " +
    "anchor; it reads no row and decides nothing about a school",
  "src/lib/xero-operation-outbox-payload.ts":
    "registers the contact-details queue type and its expected Organisation " +
    "anchor; it reads no row and decides nothing about a school",
  "src/lib/xero-operation-outbox.ts":
    "dispatches a contact-details row to its sender by the row's Organisation " +
    "anchor; it decides nothing about a school",
  "src/lib/xero-operation-retry.ts":
    "hands a failed contact-details row back to the outbox with its stored " +
    "payload; it decides nothing about a school",
  "src/lib/step-up-routes.ts":
    "lists the contact edit as a step-up operation by file and export name; " +
    "it reads no row",
  "src/app/api/admin/organisations/[id]/contact/route.ts":
    "parses and delegates the officer's read and correction of a school's " +
    "email and phone to school-organisation-contact-edit.ts",
  "src/app/api/admin/organisations/[id]/contact/retry/route.ts":
    "retries the school's latest failed contact-details row through the Xero " +
    "operations retry; it decides nothing about a school",
  "src/components/admin/school-contact-editor.tsx":
    "the Edit school details dialog: takes a school's id and calls the routes " +
    "above; every rule is the server's",
  "src/components/admin/booking-requests/booking-request-school-record-notice.tsx":
    "mounts the Edit school details dialog for the school record a request " +
    "already names",
  "src/app/(admin)/admin/booking-desk/bookings/page.tsx":
    "mounts the Edit school details dialog in a school booking's owner cell, " +
    "by the booking's organisationId",
  "scripts/audit/audit-write-sites.ts":
    "the generated audit write-site ledger names updateSchoolOrganisationContact " +
    "as a key; it reads no row and decides nothing about a school",
};

/**
 * Identifiers this programme introduced. Every one of them was measured at ZERO
 * occurrences in the tree immediately before stage 1, which is what makes the
 * census exact rather than approximate. The delegate and select forms are
 * written narrowly on purpose: a bare `organisation` token would collide with
 * the long-standing `UserType` value of that name (`src/lib/access-roles.ts`)
 * and with the Xero ORGANISATION the finance code talks to, and neither of
 * those is this record.
 *
 * WHAT THE DELEGATE PATTERN DOES AND DOES NOT REACH. It is anchored on a word
 * boundary, not on a leading dot, so it catches the ALIASED DESTRUCTURE
 * (`const { organisation } = prisma` and then `organisation.findMany()`) as
 * well as `prisma.organisation.findMany()`. That shape is called out because
 * the very file this census borrows its walker from
 * (`support/booking-guest-night-writer-scan.ts`) counts aliased delegates with
 * a syntax tree precisely because the shape occurs in this repository.
 *
 * Four forms remain out of reach, and all four are STATED LIMITS rather than
 * gaps worth more regex: a bracket delegate, a delegate resolved through a
 * variable, a raw `$queryRaw` naming the table (the bare token is deliberately
 * unscanned, for the collision reason above — though raw SQL naming the COLUMN
 * is caught, because pattern 1 is a bare substring), and a property read on an
 * already-fetched row. The last of those is only reachable AFTER one of the
 * caught forms fetched the data.
 */
/**
 * The owner projection's own selection, in both the value and the type
 * spelling, plus the two lines of comment the sweep wrote above it. Stripped
 * before the census reads a file (#3369) — see the note above for why.
 */
const OWNER_PROJECTION = [
  // The Prisma selection, in the spellings the sweep wrote: on its own line,
  // inline beside a `member: true`, and — on the wall display, where an email
  // is forbidden outright — the name alone.
  /organisation: \{ select: \{ name: true,? email: true,? \} \},?/g,
  /organisation: \{ select: \{ name: true,? \} \},?/g,
  // The same thing declared in a `GetPayload` type argument.
  /organisation: \{ select: \{ name: true; email: true;? \} \};?/g,
  // An AI app connection shape (ALP-719) sending the owner's name, as the
  // admin screen shows it: an allow-list of what a connection is sent, never
  // a select. Without `select:` it is not valid Prisma, so it cannot hide one.
  /organisation: \{ name: true \},?/g,
  // And declared as a plain TypeScript field by a caller that wrote its own
  // row shape rather than deriving one.
  /organisation: \{ name: string; email: string \| null \}(?: \| null)?;?/g,
  // The sweep's own marker comment above any of them, in both the one-line and
  // two-line spellings it was written in.
  // String.raw, because a plain double-quoted string is not a regex source: the
  // first cut wrote "//\s#3369…", where JavaScript folds \s to a bare s before
  // the RegExp ever sees it. Both patterns compiled to something that matched
  // nothing — harmless while the census passed anyway, and silently absent the
  // day it mattered.
  new RegExp(
    String.raw`//\s#3369: the owner may be an Organisation[^\n]*\n\s*//[^\n]*\n`,
    "g",
  ),
  new RegExp(
    String.raw`//\s#3369: the owner may be an Organisation[^\n]*\n`,
    "g",
  ),
];

/** What the census actually reads: the file with the owner projection removed. */
function withoutOwnerProjection(code: string): string {
  return OWNER_PROJECTION.reduce(
    (text, pattern) => text.replace(pattern, ""),
    code,
  );
}

const NEW_IDENTIFIERS: readonly { label: string; pattern: RegExp }[] = [
  { label: "the organisationId column", pattern: /organisationId/ },
  {
    label: "the OrganisationContact model or delegate",
    pattern: /[Oo]rganisationContact/,
  },
  { label: "the OrganisationKind enum", pattern: /OrganisationKind/ },
  {
    label: "a Prisma delegate reach for an organisation record",
    pattern:
      /\borganisation[A-Za-z]*\s*\.\s*(?:findUnique|findUniqueOrThrow|findFirst|findFirstOrThrow|findMany|create|createMany|update|updateMany|upsert|delete|deleteMany|count|aggregate|groupBy)\b/,
  },
  {
    label: "an organisation relation in a select, include or nested write",
    pattern: /organisation:\s*(?:true|\{)/,
  },
];

describe("#3367: the organisation link is read by EXACTLY the declared files", () => {
  const scanned = sourceFiles().map((file) => ({
    path: relativeSource(file),
    // #3369: with the owner projection stripped. Selecting it is the accessor's
    // input, not a decision about a school — see the note above `DECLARED_FILES`.
    code: withoutOwnerProjection(readFileSync(file, "utf8")),
  }));

  it("scans a meaningful number of source files", () => {
    // A walker that silently found nothing would make every assertion below
    // vacuous, which is how a census fails without failing.
    expect(scanned.length).toBeGreaterThan(500);
  });

  it("every owner-projection pattern actually strips what it claims to", () => {
    // Two of these were written as double-quoted strings whose `\s` JavaScript
    // folded to a bare `s` before the RegExp saw it, so they matched nothing.
    // Harmless while the census passed anyway — and silently absent the day a
    // reader wrote its marker comment and expected it to be stripped.
    const stripped = withoutOwnerProjection(
      [
        "      // #3369: the owner may be an Organisation; bookingOwner() reads both.",
        "      organisation: { select: { name: true, email: true } },",
        "      // #3369: the owner may be an Organisation; bookingOwner() reads",
        "      // both, and the wall display forbids an email outright.",
        "      organisation: { select: { name: true } },",
        "      keep: this,",
      ].join("\n"),
    );
    expect(stripped).not.toContain("#3369");
    expect(stripped).not.toContain("organisation:");
    expect(stripped).toContain("keep: this,");
  });

  for (const { label, pattern } of NEW_IDENTIFIERS) {
    it(`finds ${label} only in the declared files`, () => {
      const hits = scanned
        .filter(({ code }) => pattern.test(code))
        .map(({ path }) => path)
        .filter((path) => !(path in DECLARED_FILES));

      expect(
        hits,
        "A file outside the declared set DECIDES something about a school. " +
          "Selecting the owner projection beside a member is exempt (#3369) " +
          "because `bookingOwner()` cannot work without it; anything else — a " +
          "delegate reach, the contact model, the kind enum, a write of the " +
          "link, or a wider select — is a reader somebody has to argue for. " +
          "If this file really must name it, add it to DECLARED_FILES with " +
          "the role it plays.",
      ).toEqual([]);
    });
  }

  it("FAILS when an undeclared file starts reading the link (fixture proof)", () => {
    const injected = [
      {
        path: "src/lib/some-new-reader.ts",
        code: "const owner = booking.organisationId;",
      },
    ];
    const hits = injected
      .filter(({ code }) => NEW_IDENTIFIERS[0].pattern.test(code))
      .map(({ path }) => path)
      .filter((path) => !(path in DECLARED_FILES));

    expect(hits).toEqual(["src/lib/some-new-reader.ts"]);
  });

  it("FAILS on an ALIASED delegate, not only on a dotted one (fixture proof)", () => {
    // The walker this census borrows counts aliased delegates with a syntax
    // tree because the shape is real here, so the regex is anchored on a word
    // boundary rather than on a leading dot. Both forms must be caught, and a
    // near-miss that is NOT a delegate reach must not be.
    const delegate = NEW_IDENTIFIERS.find(({ label }) =>
      label.includes("Prisma delegate"),
    )!.pattern;

    expect(
      delegate.test("const { organisation } = prisma;\norganisation.findMany();"),
    ).toBe(true);
    expect(delegate.test("await prisma.organisation.findUnique({ where });")).toBe(
      true,
    );
    expect(delegate.test("await prisma.organisationContact.create({ data });")).toBe(
      true,
    );
    // The boundary really is a boundary: a longer identifier that merely ENDS
    // in the word is not a delegate reach for this record.
    expect(delegate.test("const rows = await suborganisation.findMany();")).toBe(
      false,
    );
  });

  it("keeps the declared files genuinely declared", () => {
    // A stale allowlist entry is a censused file nobody is watching any more.
    // Each declared file must still name at least one of the identifiers.
    for (const path of Object.keys(DECLARED_FILES)) {
      const file = scanned.find((s) => s.path === path);
      expect(
        file,
        `${path} is declared in DECLARED_FILES but was not scanned`,
      ).toBeDefined();
      expect(
        NEW_IDENTIFIERS.some(({ pattern }) => pattern.test(file?.code ?? "")),
        `${path} no longer names any organisation identifier — drop its DECLARED_FILES entry`,
      ).toBe(true);
    }
  });
});

/**
 * The declared files do the JOB they are declared for.
 *
 * Without this, the allowlist above degrades into a list of files that happen to
 * mention a word: stage 1's census could afford that, because its answer was
 * "nobody", but an allowlist of READERS has to say what each one reads FOR or it
 * stops being a contract and becomes an exemption list.
 */
describe("#3367: each declared reader still plays its declared part", () => {
  const read = (path: string) => readFileSync(join(REPO, path), "utf8");

  it("approval resolves the school and links it from the booking and the request", () => {
    const source = read("src/lib/school-booking-request.ts");
    expect(source).toContain("resolveOrCreateSchoolOrganisation(tx, {");
    // EIGHT sites, and the count is the point: a school approval that took the
    // held-conversion branch and silently lost its organisation would be
    // invisible without it. Measured on the tree — the fresh-create booking,
    // the held-conversion booking update, the teacher association's `where` and
    // its `create`, the converted booking request, the teacher RECONCILE and
    // the audit row that records a removal, and — added by #3369 — the MAPPED
    // CONTACT's own association (one insert, ALP-1299), which is where an
    // officer's "this person is who we deal with at that school" now lives
    // instead of on the booking's owner. A number that moves means a site was added or lost,
    // and either way somebody has to look.
    expect(
      [...source.matchAll(/organisationId: organisation\.id/g)].length,
      "the fresh booking, the held conversion, both halves of the teacher " +
        "association, the booking request, the teacher reconcile, its audit " +
        "row and the mapped contact's association must all carry the school",
    ).toBe(8);
    // The reconcile is not optional: appending teacher rows without removing
    // the ones no longer named is what froze a school's Xero contact on people
    // who had left.
    expect(source).toContain("reconcileOrganisationTeachers(tx, {");
    expect(source).toContain("OrganisationContactRole.TEACHER");
  });

  it("the school resolve is called ONLY inside the locked approval transaction", () => {
    // Its unique-name claim is the global lock the approval transaction already
    // holds; calling it anywhere else reintroduces the race it relies on.
    const callers = sourceFiles()
      .map((file) => ({
        path: relativeSource(file),
        code: readFileSync(file, "utf8"),
      }))
      .filter(
        ({ path, code }) =>
          path !== "src/lib/school-organisations.ts" &&
          /resolveOrCreateSchoolOrganisation\s*\(/.test(code),
      )
      .map(({ path }) => path);
    expect(callers).toEqual(["src/lib/school-booking-request.ts"]);
  }, CENSUS_TIMEOUT_MS);

  it("derives the named people from the organisation's own contact rows", () => {
    // The reason the split half is declared: it is the reader of
    // `OrganisationContact`, and what it reads is what reaches Xero.
    const source = read("src/lib/organisation-xero-contact-persons.ts");
    expect(source).toContain("db.organisation.findUnique(");
    expect(source).toContain("contacts: {");
    // Derived on every resolve, never from a snapshot taken at create time —
    // that is what makes "the next approval refreshes it" true.
    expect(source).toContain("contactPersonsFingerprint");
  });

  it("the organisation is the invoiced party, and the member is the fallback", () => {
    const source = read("src/lib/organisation-xero-contacts.ts");
    const start = source.indexOf(
      "export async function findOrCreateXeroContactForInvoicedParty(",
    );
    expect(start, "the invoiced-party resolver must still exist").toBeGreaterThan(
      -1,
    );
    const rest = source.slice(start);
    const body = rest.slice(0, rest.indexOf("\n}\n"));
    expect(body.length, "its body must be bounded, not empty").toBeGreaterThan(150);
    expect(body).toContain("booking.organisationId");
    expect(body).toContain("findOrCreateXeroContactForOrganisation(");
    // The member arm is today's behaviour to the letter, so a booking with no
    // organisation is unchanged. Since #3369 the member id is read through the
    // one-home accessor into a local, because past the organisation branch a
    // member is GUARANTEED — `Booking_owner_exactly_one` makes a booking with
    // neither unrepresentable — and the resolver says so out loud rather than
    // falling back to whoever a contact search happens to return.
    expect(body).toContain("const memberId = bookingOwner(booking).memberId;");
    expect(body).toContain("throw new BookingOwnerMissingError()");
    expect(body).toContain("findOrCreateXeroContact(memberId, options)");
  });

  it("repairs a stale contact reference against the INVOICED party", () => {
    // `retryXeroWriteWithContactRepair` is keyed on a member and its DEFAULT
    // repair searches Xero by email — which on a school booking finds the
    // teacher whose address the school recorded and re-sends the school's
    // invoice against that person. The invoice path must therefore hand it the
    // invoiced-party repair rather than take the default.
    const source = read("src/lib/xero-booking-invoices.ts");
    expect(source).toContain("repairContactLink: invoicedPartyContactRepair(");
  });

  it("the two-homes refusal reads the organisation side, from every linker", () => {
    const source = read("src/lib/xero-contact-home.ts");
    expect(source).toContain("tx.organisation.findFirst({");
    expect(source).toContain("XeroContactTwoHomesError");
    for (const caller of [
      "src/lib/xero-contacts.ts",
      "src/lib/xero-manual-contact-link.ts",
      "src/lib/organisation-xero-contacts.ts",
      // #2939 closed the two INV-INT-019 named as unguarded. The inbound patch
      // claims a link from a Xero contact the sync fetched, and the bulk member
      // import creates a member already holding one; a school's organisation
      // contact carries the school's own address, so both were doors the
      // deterministic adoption could walk through unwatched.
      "src/lib/xero-contact-create-recovery.ts",
      "src/lib/xero-member-import.ts",
    ]) {
      expect(read(caller), `${caller} must take the refusal`).toContain(
        "assertXeroContactHasNoOtherHome(",
      );
      expect(read(caller), `${caller} must take the contact-home lock`).toContain(
        "lockXeroContactHome(",
      );
    }
  });

  it("the transfer establishes the school's own member from the DATABASE", () => {
    // The one exception to the refusal, and the thing that keeps it narrow. A
    // caller-supplied member id would make it fire on whatever a mistaken call
    // site passed, so all four legs are reads inside the locked transaction.
    const source = read("src/lib/xero-contact-home.ts");
    const start = source.indexOf(
      "export async function takeXeroContactFromSchoolsOwnMember(",
    );
    expect(start, "the transfer must still exist").toBeGreaterThan(-1);
    const body = source.slice(start);
    // Legs 1 and 2 read BOTH generations of the tie, and the request half is
    // the load-bearing one: `Booking.organisationId` is written only from this
    // release, so a returning school's earlier booking carries NULL and a
    // booking-only leg 1 would answer "no" for every school that has booked
    // before — the transfer would never fire for the case it exists for.
    expect(body).toContain("tx.booking.findMany({");
    expect(body).toContain("tx.bookingRequest.findMany({");
    expect(body).toContain("convertedMemberId: holder.id");
    expect(body).toContain("schoolName: true");
    // And the name comparison goes through the ONE matching rule, never a
    // second spelling of it (INV-SSOT) — the rule that is the SAME folding
    // Xero's own name search applies, because a proof stricter than the match
    // that produced the candidate refuses the rows the search accepted.
    expect(body).toContain("isSameOrganisationName(");
    expect(source).toContain('from "@/lib/school-organisations"');
    expect(
      read("src/lib/school-organisations.ts"),
      "the predicate must fold what the contact search folds, from its one home",
    ).toContain(
      'import { normalizeXeroContactMatchValue } from "@/lib/xero-contact-name-match"',
    );
    // Leg 2 refuses on EVIDENCE: another organisation id, or free text that
    // positively resolves to another school. A name nothing answers to is
    // ambiguous and must not out-vote history that positively resolves.
    expect(body).toContain("findOtherSchoolOrganisationsNamed(tx, {");
    // Leg 3 and leg 4: it cannot sign in, and it is not a named teacher.
    expect(body).toContain("if (holder.canLogin) return null;");
    expect(body).toContain("tx.organisationContact.findUnique({");
    // The hand-over: the column, its ledger row, and the audit, all on `tx`.
    expect(body).toContain("data: { xeroContactId: null }");
    expect(body).toContain("tx.xeroObjectLink.updateMany({");
    expect(body).toContain('action: "xero.contact.moved_to_organisation"');
    expect(body).toContain('category: "xero"');
  });

  it("the organisation resolve still refuses AFTER it transfers", () => {
    // Order is the whole safety argument: the transfer removes a legitimate
    // holder and the refusal decides every other case, so a transfer that
    // declines to fire can only ever produce a refusal.
    const source = read("src/lib/organisation-xero-contacts.ts");
    const transfer = source.indexOf("takeXeroContactFromSchoolsOwnMember(tx, {");
    const refusal = source.indexOf("assertXeroContactHasNoOtherHome(tx, {");
    expect(transfer).toBeGreaterThan(-1);
    expect(refusal).toBeGreaterThan(transfer);
    // And the retired fallback stays retired: an Organisation-linked booking is
    // invoiced as the Organisation or not at all.
    expect(source).not.toContain("OrganisationXeroContactHeldByMemberError");
  });
});
