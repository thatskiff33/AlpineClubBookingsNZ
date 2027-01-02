import "server-only";

import type { auth } from "@/lib/auth";
import type { FeatureFlags } from "@/config/schema";
import { createAuditLog } from "@/lib/audit";
import { readBookingCreditNotes } from "@/lib/booking-credit-notes";
import { BookingInvoiceNotAvailableError } from "@/lib/booking-invoice";
import { bookingOwner } from "@/lib/booking-owner";
import { formatBookingReference } from "@/lib/booking-reference";
import {
  generatedBookingInvoiceOnOffer,
  generatedInvoiceIsTaxInvoice,
  primaryXeroInvoiceOnOffer,
  taxInvoiceOnOffer,
  type BookingCreditNote,
  type BookingInvoiceOffer,
  type BookingTaxInvoice,
  type GeneratedInvoiceTaxPeriod,
} from "@/lib/booking-invoice-access";
import { recordedChangeFeeCents } from "@/lib/booking-payment-state";
import { bookingHasAnySupplementaryInvoiceEvidence } from "@/lib/booking-supplementary-invoice-identities";
import { clubDownloadFilename } from "@/lib/club-download-filename";
import { readClubGstNumber } from "@/lib/club-gst-number-settings";
import { getClubIdentity } from "@/lib/club-identity-settings";
import { clubTaxPeriodIsRecorded } from "@/lib/club-tax-settings";
import { readBookingInvoiceGst } from "@/lib/member-money/doors";
import { loadEffectiveModuleFlagsStrict } from "@/lib/module-settings";
import { prisma } from "@/lib/prisma";
import type { RateLimitResult } from "@/lib/rate-limit";
import { callXeroApi, getAuthenticatedXeroClient } from "@/lib/xero-api-client";
import { resolveAnchoredClubTax } from "@/lib/xero-tax-anchors";
import { isXeroConnected } from "@/lib/xero-token-store";
import {
  bookingDetailEntitlementFilter,
  resolveBookingDetailViewer,
  type BookingDetailViewer,
} from "./booking-detail-viewer";
import { renderGeneratedBookingInvoice } from "./booking-invoice-generated";
import { renderBookingStatement } from "./booking-statement-render";
import { loadBookingDetail, type BookingDetailRecord } from "./load-booking-detail";

type BookingInvoiceSession = NonNullable<Awaited<ReturnType<typeof auth>>>;

/**
 * The booking invoice download (#5066), behind the booking page's Download
 * invoice, credit-note and statement buttons, `GET /api/bookings/[id]/invoice`,
 * `GET /api/bookings/[id]/invoice/credit-notes/[creditNoteId]` and
 * `GET /api/bookings/[id]/invoice/statement`.
 *
 * XERO OFF (slice 2, owner decision 1). The invoice is the app's own document
 * (`GENERATED`, `generatedBookingInvoiceOnOffer`, rendered by
 * `renderGeneratedBookingInvoice`); there are no credit notes. For a booking in
 * a GST-registered period the club recorded it is a "Tax invoice" (#5291), with
 * the club's GST number and the GST the journal recorded; with either missing
 * the booking is pointed at the club instead (`taxInvoiceOnOffer`). The read carries
 * the booking page's entitlement filter (#5459). A plain member who neither
 * owns the booking nor is a guest on it, and anyone asking for a removed
 * booking, gets no row and no relations — the same read as an id that does not
 * exist. The viewer is resolved on a row that did load. Someone who cannot see
 * the booking's money (`canSeeOwnerCredit`), and a removed booking that is
 * nonetheless in hand, is not found before the module flags are read, so a
 * failed settings read cannot tell them the booking exists. A removed booking
 * is always cancelled and never on offer.
 * For a viewer who may see a booking that is still there, the module flags, the
 * tax schedule, the GST number and the recorded GST are all read strictly: a
 * failed read offers nothing, and
 * the download answers `SETTINGS_UNAVAILABLE`.
 * Everything below about Xero applies only while the Xero module is on.
 *
 * WHICH INVOICE. Only the booking's primary Xero invoice (`Payment.xeroInvoiceId`),
 * and only when nothing says the booking has another invoice the member is
 * billed by. Two checks say so, and either is enough for a "please ask the
 * club" line instead of an incomplete record:
 *
 * - any ADDITIONAL ledger row on the payment (an extra charge, asked or
 *   withdrawn), as loaded by the page's own read; and
 * - any supplementary invoice evidence on the booking's supplementary anchors
 *   (`bookingHasAnySupplementaryInvoiceEvidence`): bank demand, card receipt,
 *   unsent or failed create, inactive link, unclassifiable second ask.
 *
 * Those anchors (Booking, BookingModification, edit-review ManualRefundTask) are
 * where every supplementary invoice writer anchors. The booking's other Xero
 * invoices bill no one on this page: a card-refund reversal invoice bills the
 * Stripe clearing account (`INV-PAY-151`), and a kept late capture's invoice
 * exists only on a cancelled booking, which is never offered.
 *
 * WHICH CREDIT NOTES (owner decision on PR #5201, 17 Nov 2026: the invoice is
 * shown with the credits and payments applied). Every credit note the app holds
 * the Xero id of against the booking (`readBookingCreditNotes`), each its own
 * download. A credit note does not turn the offer into "ask the club": it is
 * listed beside the invoice instead. The invoice route takes no id from the
 * client; the credit-note route serves only an id in the offer's list, so it
 * cannot fetch an arbitrary credit note.
 *
 * THE STATEMENT (#5292, which contributor relays on PR #5201 and #5066 put the
 * statement into; its design is the lane's choice from the ALP-758 plan). One PDF of the invoice number, each credit note, the
 * payments and the balance, served only beside Xero's invoice (`XERO_INVOICE`),
 * so it has exactly the invoice's audience and every refusal is the same "not
 * found". The app renders it from the page's own readers
 * (`renderBookingStatement`): no Xero call, so no connection check either.
 *
 * Read-only apart from the audit row: the generated document makes no provider
 * call at all; the one Xero call runs outside any transaction, through the
 * metered `callXeroApi` with no retries, and never arms the process-wide outage
 * breaker (#2394's rule for a read behind a person's
 * button). Each successful download writes one audit row AFTER the PDF exists
 * (Xero's, or the generated one with its `source: "GENERATED"`); if that row
 * cannot be written the PDF is not handed over (owner decision 5 on
 * #5066: each download writes an audit row).
 *
 * LIMITS. The route charges the per-member budget before calling this. The
 * per-booking budget is charged here (`chargeBookingLimit`), only once the
 * caller is authorised and the document is on offer, so someone who merely
 * holds another member's booking id cannot spend that booking's allowance.
 */
export type BookingInvoiceDownload =
  | { kind: "PDF"; body: Buffer; fileName: string }
  | { kind: "NOT_FOUND" }
  | { kind: "RATE_LIMITED"; limit: RateLimitResult }
  | { kind: "XERO_NOT_CONNECTED" }
  | { kind: "XERO_UNAVAILABLE" }
  | { kind: "AUDIT_FAILED" }
  /** The club's module settings or GST records could not be read, so which document is the invoice is unknown. */
  | { kind: "SETTINGS_UNAVAILABLE" };

/** Which of the booking's documents a download asks for: the invoice, one credit note, or the statement (#5292). */
export type BookingInvoiceDocument =
  | { kind: "INVOICE" }
  | { kind: "CREDIT_NOTE"; creditNoteId: string }
  | { kind: "STATEMENT" };

/**
 * The booking's tax schedule or anchor, the club's GST number or the booking's
 * recorded GST could not be read, so which generated document may be made is
 * unknown. Never read as "no recorded status", "no number set" or "not
 * charged": the page offers nothing and the download refuses (`SETTINGS_UNAVAILABLE`).
 */
export class BookingInvoiceSettingsUnavailableError extends Error {
  constructor(options?: { cause?: unknown }) {
    super("The club's GST records could not be read, so no generated invoice is offered.", options);
    this.name = "BookingInvoiceSettingsUnavailableError";
  }
}

/**
 * The period in force at the booking's tax anchor, through the one schedule
 * lookup the Xero documents use (`resolveAnchoredClubTax`), never re-derived.
 */
async function readGeneratedInvoiceTaxPeriod(bookingId: string): Promise<GeneratedInvoiceTaxPeriod> {
  const { period, treatment } = await resolveAnchoredClubTax({ kind: "booking", bookingId });
  return { recorded: clubTaxPeriodIsRecorded(period), registered: treatment.registered };
}

const offerDependencies = {
  hasAnySupplementaryInvoice: bookingHasAnySupplementaryInvoiceEvidence,
  creditNotes: readBookingCreditNotes,
  generatedInvoiceTax: readGeneratedInvoiceTaxPeriod,
  gstNumber: () => readClubGstNumber(),
  recordedGst: (input: Parameters<typeof readBookingInvoiceGst>[1]) => readBookingInvoiceGst(prisma, input),
};

/**
 * The page's and the routes' one answer to "what invoice does this viewer get"
 * (`BookingInvoiceOffer`). With the Xero module off it is the generated
 * document's pure rule and nothing else. With it on, the supplementary and
 * credit-note reads run only once the cheap gates (audience, module,
 * lifecycle, primary invoice, ledger rows) have said yes.
 */
export async function resolveBookingInvoiceOffer(
  input: {
    booking: BookingDetailRecord;
    viewer: Pick<BookingDetailViewer, "canSeeOwnerCredit" | "nonOwnerAdminViewer">;
    modules: Pick<FeatureFlags, "xeroIntegration">;
  },
  dependencies = offerDependencies,
): Promise<BookingInvoiceOffer> {
  const { booking } = input;
  if (!input.modules.xeroIntegration) return generatedOffer(input, dependencies);
  const primary = primaryXeroInvoiceOnOffer({
    viewer: input.viewer,
    booking,
    xeroModuleOn: input.modules.xeroIntegration,
  });
  if (!primary) return { kind: "NONE" };
  const askClub = { kind: "ASK_CLUB", staffViewer: input.viewer.nonOwnerAdminViewer } as const;
  // The page's read loads the payment's ADDITIONAL rows (any status, withdrawn
  // included); one is enough to say a further invoice may exist.
  if ((booking.payment?.transactions.length ?? 0) > 0) return askClub;
  if (await dependencies.hasAnySupplementaryInvoice(booking.id)) return askClub;
  const creditNotes = await dependencies.creditNotes({
    id: booking.id,
    paymentId: booking.payment?.id ?? null,
    ownerMemberId: bookingOwner(booking).memberId,
    modificationIds: booking.modifications.map((modification) => modification.id),
  });
  return { kind: "XERO_INVOICE", invoiceNumber: primary.invoiceNumber, creditNotes };
}

/**
 * The Xero-off offer: the generated document's pure rule, then, only once it
 * says GENERATED, whether the booking already has Xero documents from when the
 * module was on (a supplementary invoice, or a credit note the app holds the
 * id of). One is enough to point the booking at the club instead: a generated
 * "Invoice" beside Xero's would be a second document for the same debt. Last,
 * which form the tax period at the booking's anchor gives it
 * (`readGeneratedTaxForm`); a failed read there throws
 * `BookingInvoiceSettingsUnavailableError`, never GENERATED.
 */
async function generatedOffer(
  input: Parameters<typeof resolveBookingInvoiceOffer>[0],
  dependencies: typeof offerDependencies,
): Promise<BookingInvoiceOffer> {
  const { booking, viewer } = input;
  const offer = generatedBookingInvoiceOnOffer({ viewer, booking, xeroModuleOn: false });
  if (offer?.kind !== "GENERATED") return offer ?? { kind: "NONE" };
  const xeroDocuments =
    (await dependencies.hasAnySupplementaryInvoice(booking.id)) ||
    (
      await dependencies.creditNotes({
        id: booking.id,
        paymentId: booking.payment?.id ?? null,
        ownerMemberId: bookingOwner(booking).memberId,
        modificationIds: booking.modifications.map((modification) => modification.id),
      })
    ).length > 0;
  if (xeroDocuments) return { kind: "ASK_CLUB", staffViewer: viewer.nonOwnerAdminViewer, reason: "XERO_DOCUMENTS" };
  let form: Awaited<ReturnType<typeof readGeneratedTaxForm>>;
  try {
    form = await readGeneratedTaxForm(booking, dependencies);
  } catch (error) {
    throw new BookingInvoiceSettingsUnavailableError({ cause: error });
  }
  if ("refused" in form) return { kind: "ASK_CLUB", staffViewer: viewer.nonOwnerAdminViewer, reason: form.refused };
  return { ...offer, taxInvoice: form.taxInvoice };
}

/**
 * The plain "Invoice" (`taxInvoice: null`), a "Tax invoice" or why there is
 * none (#5291). The GST number and the journal are read only for a booking in a
 * recorded GST-registered period, and the journal only once there is a number.
 * The cents matched against the journal are the ones the document bills: the
 * booking's price and its recorded change fee (`bookingInvoiceSummary`).
 */
async function readGeneratedTaxForm(
  booking: BookingDetailRecord,
  dependencies: typeof offerDependencies,
): Promise<{ taxInvoice: null } | ReturnType<typeof taxInvoiceOnOffer>> {
  if (!generatedInvoiceIsTaxInvoice(await dependencies.generatedInvoiceTax(booking.id))) return { taxInvoice: null };
  const gstNumber = await dependencies.gstNumber();
  const gst = gstNumber === null ? null : await dependencies.recordedGst({
    bookingId: booking.id,
    stayCents: booking.finalPriceCents,
    feeCents: recordedChangeFeeCents(booking.payment),
  });
  return taxInvoiceOnOffer(gstNumber, gst);
}

const FILE_NAME_STEM: Readonly<Record<BookingInvoiceDocument["kind"], string>> = {
  INVOICE: "invoice",
  CREDIT_NOTE: "credit-note",
  STATEMENT: "statement",
};

/**
 * `<club>-invoice-<number>.pdf`, `<club>-credit-note-<number>.pdf` or
 * `<club>-statement-<invoice number>.pdf`, else the booking reference in place
 * of the number; header-safe characters only, and never a person's name.
 */
export function bookingInvoiceFileName(
  clubShortName: string,
  bookingId: string,
  document: { kind: BookingInvoiceDocument["kind"]; number: string | null },
): string {
  const label = (document.number?.trim() || formatBookingReference(bookingId)).replace(/[^A-Za-z0-9._-]/g, "-");
  return clubDownloadFilename(clubShortName, `${FILE_NAME_STEM[document.kind]}-${label}`, "pdf");
}

const XERO_PDF_READ = {
  workflow: "bookingInvoiceDownload",
  maxRetries: 0,
  maxTransientRetries: 0,
  maxWaitSec: 0,
  armTransientBreaker: false,
} as const;

const downloadDependencies = {
  loadBooking: loadBookingDetail,
  // STRICT (#5066 review): the forgiving loader answers a failed read with every
  // optional module off, which here would mean "Xero off" and hand a Xero club a
  // generated document. A failed read refuses the download instead.
  modules: () => loadEffectiveModuleFlagsStrict(),
  offer: resolveBookingInvoiceOffer,
  xeroConnected: isXeroConnected,
  clubShortName: async () => (await getClubIdentity()).shortName,
  fetchXeroInvoicePdf: async (invoiceId: string): Promise<Buffer> => {
    const { xero, tenantId } = await getAuthenticatedXeroClient();
    const result = await callXeroApi(() => xero.accountingApi.getInvoiceAsPdf(tenantId, invoiceId), {
      ...XERO_PDF_READ,
      operation: "getInvoiceAsPdf",
      resourceType: "INVOICE",
    });
    return Buffer.from(result.body);
  },
  fetchXeroCreditNotePdf: async (creditNoteId: string): Promise<Buffer> => {
    const { xero, tenantId } = await getAuthenticatedXeroClient();
    const result = await callXeroApi(() => xero.accountingApi.getCreditNoteAsPdf(tenantId, creditNoteId), {
      ...XERO_PDF_READ,
      operation: "getCreditNoteAsPdf",
      resourceType: "CREDIT_NOTE",
    });
    return Buffer.from(result.body);
  },
  renderGenerated: renderGeneratedBookingInvoice,
  renderStatement: renderBookingStatement,
};

/** The one document a download serves, once the offer has said yes to it. */
type ServedDocument =
  | { kind: "GENERATED"; notYetApproved: boolean; taxInvoice: BookingTaxInvoice | null }
  | { kind: "XERO_INVOICE"; invoiceId: string; invoiceNumber: string | null }
  | { kind: "XERO_CREDIT_NOTE"; creditNote: BookingCreditNote }
  | { kind: "STATEMENT"; invoiceNumber: string | null; creditNotes: BookingCreditNote[] };

/**
 * Which document the offer serves for this request, or null. Every refusal —
 * audience, module, lifecycle, no invoice, a further invoice, a credit note not
 * on this booking (or any credit note or statement with Xero off) — is the same "not found",
 * so the answer reveals nothing about the booking.
 */
function servedDocument(
  offer: BookingInvoiceOffer,
  booking: BookingDetailRecord,
  document: BookingInvoiceDocument,
): ServedDocument | null {
  if (offer.kind === "GENERATED") {
    return document.kind === "INVOICE" ? offer : null;
  }
  if (offer.kind !== "XERO_INVOICE") return null;
  const invoiceId = booking.payment?.xeroInvoiceId;
  if (!invoiceId) return null;
  if (document.kind === "INVOICE") return { kind: "XERO_INVOICE", invoiceId, invoiceNumber: offer.invoiceNumber };
  if (document.kind === "STATEMENT") {
    return { kind: "STATEMENT", invoiceNumber: offer.invoiceNumber, creditNotes: offer.creditNotes };
  }
  const creditNote = offer.creditNotes.find((note) => note.creditNoteId === document.creditNoteId);
  return creditNote ? { kind: "XERO_CREDIT_NOTE", creditNote } : null;
}

type FetchedDocument =
  | { kind: "BODY"; body: Buffer; metadata: Record<string, unknown> }
  | Extract<BookingInvoiceDownload, { kind: "NOT_FOUND" | "XERO_NOT_CONNECTED" | "XERO_UNAVAILABLE" }>;

/** The PDF itself, with what the audit row records about which document it is. */
async function fetchServedDocument(
  served: ServedDocument,
  booking: BookingDetailRecord,
  dependencies: typeof downloadDependencies,
): Promise<FetchedDocument> {
  if (served.kind === "GENERATED") {
    try {
      const generated = await dependencies.renderGenerated(booking, served);
      return {
        kind: "BODY",
        body: generated.body,
        // What the club issued, so an officer can answer "what did we send?"
        // (review finding 11): the document's date and its figures.
        metadata: {
          source: "GENERATED",
          documentTitle: generated.data.title,
          ...(served.taxInvoice ?? {}),
          notYetApproved: served.notYetApproved,
          documentDate: generated.data.documentDate,
          totalCents: generated.data.totalCents,
          balanceCents: generated.balanceCents,
        },
      };
    } catch (error) {
      // Defensive: the offer ran the same line check on this same record, so
      // this means the two have drifted; answer as the button's stale page.
      if (error instanceof BookingInvoiceNotAvailableError) return { kind: "NOT_FOUND" };
      throw error;
    }
  }
  if (served.kind === "STATEMENT") {
    // The app's own records only: no Xero call, so no connection check.
    const statement = await dependencies.renderStatement(booking, served);
    return {
      kind: "BODY",
      body: statement.body,
      // What the club issued: the document's date and the figures it
      // printed, each as its own row shows it. `bookingTotalCents` is the
      // printed "Booking total" without the change fee, so it is not named
      // like the generated invoice's `totalCents` (total plus change fee).
      metadata: {
        source: "APP",
        xeroInvoiceNumber: served.invoiceNumber,
        documentDate: statement.data.documentDate,
        bookingTotalCents: statement.summary.totalCents,
        changeFeeCents: statement.summary.changeFeeCents,
        balanceCents: statement.summary.balanceCents,
        balanceWhen: statement.summary.balanceWhen,
        creditNoteCount: served.creditNotes.length,
      },
    };
  }
  let body: Buffer;
  try {
    if (!(await dependencies.xeroConnected())) return { kind: "XERO_NOT_CONNECTED" };
    body =
      served.kind === "XERO_CREDIT_NOTE"
        ? await dependencies.fetchXeroCreditNotePdf(served.creditNote.creditNoteId)
        : await dependencies.fetchXeroInvoicePdf(served.invoiceId);
  } catch {
    return { kind: "XERO_UNAVAILABLE" };
  }
  if (body.length === 0) return { kind: "XERO_UNAVAILABLE" };
  return {
    kind: "BODY",
    body,
    metadata:
      served.kind === "XERO_CREDIT_NOTE"
        ? { source: "XERO", xeroCreditNoteNumber: served.creditNote.creditNoteNumber, creditNoteKind: served.creditNote.kind }
        : { source: "XERO", xeroInvoiceNumber: served.invoiceNumber },
  };
}

/** The audit row's summary for each served document; its action is named at the write site, for the audit census. */
const DOWNLOAD_AUDIT_SUMMARY: Readonly<Record<ServedDocument["kind"], string>> = {
  GENERATED: "Booking invoice generated and downloaded",
  XERO_INVOICE: "Booking invoice downloaded",
  XERO_CREDIT_NOTE: "Booking credit note downloaded",
  STATEMENT: "Booking statement generated and downloaded",
};

/** What the file is named for: its kind, and the Xero number it carries (none for a generated invoice). */
function servedFileName(served: ServedDocument): Parameters<typeof bookingInvoiceFileName>[2] {
  switch (served.kind) {
    case "XERO_CREDIT_NOTE":
      return { kind: "CREDIT_NOTE", number: served.creditNote.creditNoteNumber };
    case "XERO_INVOICE":
      return { kind: "INVOICE", number: served.invoiceNumber };
    case "STATEMENT":
      return { kind: "STATEMENT", number: served.invoiceNumber };
    case "GENERATED":
      return { kind: "INVOICE", number: null };
  }
}

export async function prepareBookingInvoiceDownload(
  bookingId: string,
  session: BookingInvoiceSession,
  document: BookingInvoiceDocument,
  request: { ipAddress: string | null; chargeBookingLimit: () => Promise<RateLimitResult> },
  dependencies = downloadDependencies,
): Promise<BookingInvoiceDownload> {
  // #5459: the entitlement filter is part of the read. A plain member's request
  // for somebody else's id, and any request for a removed booking, misses here
  // and loads no relations — the same read as an id that does not exist. The
  // per-member limit already ran in the route; the per-booking limit stays
  // below, after the offer.
  const booking = await dependencies.loadBooking(bookingId, {
    includeDeleted: false,
    onlyIf: bookingDetailEntitlementFilter(session.user),
  });
  if (!booking) return { kind: "NOT_FOUND" };
  const viewer = resolveBookingDetailViewer({ session, booking });
  // Before the module flags, so a settings outage cannot show a stranger this booking exists.
  // A linked guest is admitted by the filter (they can open the page) and refused here.
  if (!viewer.canSeeOwnerCredit) return { kind: "NOT_FOUND" };
  // A removed booking is never on offer. The page treats it as not found for an
  // officer (#5266); 503 here would set a deleted id apart from one that never existed.
  if (booking.deletedAt) return { kind: "NOT_FOUND" };
  let modules: Awaited<ReturnType<typeof dependencies.modules>>;
  try {
    modules = await dependencies.modules();
  } catch {
    return { kind: "SETTINGS_UNAVAILABLE" };
  }
  let offer: BookingInvoiceOffer;
  try {
    offer = await dependencies.offer({ booking, viewer, modules });
  } catch (error) {
    if (error instanceof BookingInvoiceSettingsUnavailableError) return { kind: "SETTINGS_UNAVAILABLE" };
    throw error;
  }
  const served = servedDocument(offer, booking, document);
  if (!served) return { kind: "NOT_FOUND" };

  const bookingLimit = await request.chargeBookingLimit();
  if (!bookingLimit.success) return { kind: "RATE_LIMITED", limit: bookingLimit };

  const fetched = await fetchServedDocument(served, booking, dependencies);
  if (fetched.kind !== "BODY") return fetched;

  // Booleans, not kind literals, in the action: the audit census reads every
  // literal in it as an action name.
  const isStatement = served.kind === "STATEMENT";
  const isCreditNote = served.kind === "XERO_CREDIT_NOTE";
  const owner = bookingOwner(booking);
  try {
    await createAuditLog({
      action: isStatement
        ? "booking.statement.downloaded"
        : isCreditNote
          ? "booking.credit_note.downloaded"
          : "booking.invoice.downloaded",
      memberId: session.user.id,
      actorMemberId: session.user.id,
      targetId: booking.id,
      // INV-PRIV-019: an organisation-owned booking records no subject member.
      subjectMemberId: owner.memberId,
      entityType: "Booking",
      entityId: booking.id,
      category: "booking",
      outcome: "success",
      summary: DOWNLOAD_AUDIT_SUMMARY[served.kind],
      metadata: { bookingId: booking.id, ...fetched.metadata, onBehalf: !viewer.isBookingOwner },
      ipAddress: request.ipAddress,
    });
  } catch {
    return { kind: "AUDIT_FAILED" };
  }
  const fileName = bookingInvoiceFileName(await dependencies.clubShortName(), booking.id, servedFileName(served));
  return { kind: "PDF", body: fetched.body, fileName };
}
