/**
 * AI Diagnostics — the OPERATOR-FACING NAMES OF THE CONSENT CONTROLS (ADR-004 §1;
 * owner decision, 18 Dec 2026, ALP-945).
 *
 * ONE LEAF, AND IT IMPORTS NOTHING, so every layer that has to NAME a control reads
 * the name from here (`INV-SSOT`): the panel that renders the two ticks, the
 * evidence-state sentences, the provenance line that says what was held back, and the
 * page-context omission notice (`DIAGNOSTICS_SENSITIVE_INCLUSION_COPY`). Before this
 * module the labels lived beside the ledger in `tools/consent.ts`, the evidence states
 * retyped them, and the page-context channel carried a THIRD wording — "Include this
 * record's personal details" — for a checkbox that does not exist, so an operator
 * told to tick it could not find it.
 *
 * WHAT CHANGED ON 18 DEC 2026. Three things. The first two are the owner's decisions;
 * the bounds of the third are the lane's reading of the owner's answer, and say so:
 *
 *  1. CHOOSING A RECORD IS CONSENT TO READ ITS STATE. The stethoscope on a row, or
 *     being on a member's own page, is enough for the assistant to read statuses,
 *     dates, amounts and record ids for that record. AND, ONE STEP ONLY, FOR THE
 *     RECORDS DIRECTLY LINKED TO IT (owner decision, 19 Dec 2026, recorded in
 *     ADR-004 §1): with no tick at all the assistant may read the state of a
 *     booking's owner, payment and linked bookings. Names, email addresses and
 *     typed text still need the personal-details tick.
 *  2. THE PERSONAL-DETAILS TICK IS ONLY FOR NAMES, EMAIL ADDRESSES AND TYPED TEXT, and
 *     BOTH TICKS HOLD FOR THE CONVERSATION. They used to reset after every question
 *     (D9, 12 Aug 2026). Each ticked box now shows as a badge that clears it, and
 *     "Start again" clears both.
 *  3. A RECORD FOUND BY AN EXACT SEARCH MAY JOIN THE QUESTION, at most
 *     `DIAGNOSTICS_CONSENT_SEARCH_JOIN_MAX` of them, and only while the search tick is
 *     on. The owner's answer on search was the free text "GO broader". The lane read
 *     it as the broader option it had put to the owner — "Any exact search result:
 *     any result from an exact reference, id or email search joins, up to three,
 *     with no further hop" — and that option's text set the cap of three, exact
 *     modes only and no further hop. That a searched record lasts for one question
 *     is the lane's choice, not the owner's.
 *
 * The descriptions below say all three in the operator's terms, because a checkbox
 * whose label disagrees with the server's behaviour is worse than no checkbox.
 */

/**
 * How many records found by an exact search may join ONE question.
 *
 * SMALL ON PURPOSE. With the search tick on it is the assistant, not the operator,
 * that chooses which exactly-searched record to read, and the text it reads on the
 * way — a guest name, a bank reference — is text somebody else wrote. The cap is what
 * bounds how far that text can steer it: that many records' state per question, and
 * no further, because a searched record follows no links. It lives here, beside the
 * sentence that tells the operator the number, so the two cannot drift.
 */
export const DIAGNOSTICS_CONSENT_SEARCH_JOIN_MAX = 3;

/**
 * How many audit events may have their recorded member NAMED in one question. The owner
 * decided on 18 Dec 2026 that they may be named (ALP-946); the number is the lane's.
 *
 * The person recorded against an audit event may be nobody the operator selected, so
 * neither the selected records nor the search cap above bounds these reads. This does,
 * and it lives here for the same reason: the tick's own sentence tells the operator the
 * number.
 */
export const DIAGNOSTICS_EVENT_ACTOR_LOOKUP_MAX = 3;

/**
 * The stethoscope button's name, up to the record it is about.
 *
 * `DiagnosticsRecordButton` renders it as its accessible name and tooltip, and the
 * provenance line quotes it when an answer had no record to read — so the control the
 * line sends the operator to is called what the line calls it.
 */
export const DIAGNOSTICS_RECORD_BUTTON_LABEL = "Ask diagnostics about";

/**
 * How a MEMBER joins a question, said wherever a refused read sends the operator to
 * the record button. No list renders that button for a member: a member is chosen by
 * asking from their own page, whose address names them. A sentence that stopped at
 * "choose it with its button" answered a refused member read with a control that does
 * not exist. The census in `page-context/__tests__/registry.test.ts` fails when the
 * record kinds with no button on any list stop being exactly the member.
 */
export const DIAGNOSTICS_MEMBER_NO_BUTTON_HINT =
  "a member has no button: ask from that member's own page";

/**
 * What the record control looks like and is called: an icon with no visible text, so
 * every sentence that sends an operator to it says both. One phrase, so they cannot drift.
 */
export const DIAGNOSTICS_RECORD_CONTROL_PHRASE = `the small stethoscope icon (its “${DIAGNOSTICS_RECORD_BUTTON_LABEL}” button)`;

/**
 * How to bring a refused record into a question, for the two sentences that are fixed
 * per refusal reason and per evidence state and so cannot know the page they are read
 * on (`tools/types.ts`, `case/states.ts`). One sentence here, so the two cannot drift.
 */
export const DIAGNOSTICS_INCLUDE_RECORD_SENTENCE = `To include that record, choose it with ${DIAGNOSTICS_RECORD_CONTROL_PHRASE} on a list that shows one (${DIAGNOSTICS_MEMBER_NO_BUTTON_HINT}).`;

/** The full accessible name of one row's stethoscope button. */
export function diagnosticsRecordButtonLabel(subject: string): string {
  return `${DIAGNOSTICS_RECORD_BUTTON_LABEL} ${subject}`;
}

/** The visible text of every Clear button in the panel: the chip's and each badge's. */
const CLEAR = "Clear";

/**
 * The panel's "Asking about" chip: which record the next question is about.
 *
 * It is the visible half of "choosing a record is consent to read its state" — the
 * operator can see what they chose, and clear it. `hint` says what choosing it
 * allows with no tick — the record's state and, one step only, the state of what is
 * directly linked to it (owner decision, 19 Dec 2026) — and what still needs one.
 */
export const DIAGNOSTICS_SUBJECT_COPY = {
  prefix: "Asking about:",
  hint: "With no tick, the assistant reads this record's state — statuses, dates, amounts and record ids — and, one step only, the state of records directly linked to it. Names, email addresses and typed text need the personal-details tick.",
  clear: CLEAR,
  /** A record the ADDRESS names, such as a member's own page. It has no Clear. */
  pageRecord: (kind: string): string => `the ${kind} on this page`,
  /**
   * The Clear button's accessible name. It opens with the visible text, as the two
   * badges' names do, so "click Clear" still finds it by voice (WCAG 2.5.3).
   */
  clearLabel: (subject: string): string =>
    `${CLEAR}: stop asking about ${subject}`,
} as const;

/**
 * The panel's note on a screen Diagnostics has no registered page context for
 * (ALP-947): the finance dashboard, and any admin page the route registry does not
 * list. Without it the panel looks identical there and on a page it knows well, so an
 * officer asks about what they can see on the screen and is answered about nothing.
 *
 * The matcher's own words are "a page with no registered context", and the one
 * component that shows this reads that same answer (`matchDiagnosticsPageRoute`), so
 * no page can claim context here that the server would not read. It names the
 * stethoscope by `DIAGNOSTICS_RECORD_BUTTON_LABEL`, so the note calls the control what
 * the control is called, and says what it looks like, because the control is an
 * icon with no visible text.
 */
export const DIAGNOSTICS_NO_PAGE_CONTEXT_COPY = {
  heading: "AI Diagnostics cannot see this page",
  body: `It does not know what this page is showing, so it cannot explain a filter or a row here. Open a page it covers, such as a list with ${DIAGNOSTICS_RECORD_CONTROL_PHRASE} on each row, or a member's own page, and ask from there.`,
} as const;

/**
 * Which wording of the personal-details tick a question was asked under (ALP-946).
 *
 * A TICK IS CONSENT TO THE WORDS BESIDE IT. A tab opened before a deploy goes on showing
 * the old words and sending the old tick, so the browser sends this number with the tick
 * and the server refuses any read OUTSIDE the selected records unless it is the current
 * one (`createDiagnosticsConsentLedger`). A question with no number at all comes from a
 * page that predates the number, whose words covered the selected records only. What the
 * tick has always covered goes on working in that tab.
 *
 * RAISE IT when the tick's label or description changes in substance — a new kind of data
 * or of person — as `AI_DIAGNOSTICS_DISCLOSURE_VERSION` says of its own statement. A test
 * pins the words beside the number, so neither changes without somebody deciding.
 */
export const DIAGNOSTICS_CONSENT_WORDING_VERSION = 1;

/**
 * The way out for a box that IS ticked, on a page older than the current wording. Shared
 * by the sentences fixed per refusal reason and per evidence state, which cannot know
 * which of the two happened, so each says "tick it" and then this. A NEW TAB, because
 * loading the page again in this one would lose the conversation.
 */
export const DIAGNOSTICS_CONSENT_WORDING_OUTDATED_HINT =
  "If the personal-details box is already ticked, this page was opened before the wording beside that box changed: open this page again in a new tab and tick it there.";

/**
 * Operator-facing copy for the two conversation ticks (ADR-004 §1).
 *
 * `label` is the checkbox. `description` is the helper under it. `badge` is what the
 * box turns into once ticked — the visible, clearable record that the tick is still
 * on, which is the control the owner asked for in place of a per-question reset.
 */
export const DIAGNOSTICS_CONSENT_COPY = {
  /** The legend over both controls. */
  legend: "For this conversation",
  /** The personal-details tick. */
  record: {
    label: "Include personal details: names, email addresses and typed text",
    /**
     * IT NAMES THE PEOPLE, not only the records (#2785 review). The one-hop rule
     * bounds which RECORDS may be read; it does not bound how many PEOPLE those
     * records name. Picking one booking really can put a whole household in the
     * answer: the owner is a directly linked member, that member's family record
     * projects the names of their partner, parents and dependents, and the booking's
     * party lists its guests. So the words say it.
     *
     * IT ALSO SAYS WHAT A HELD TICK REACHES (ALP-945). The tick outlives the question
     * it was ticked for, so it covers a record chosen three questions later and a
     * record the assistant found by search. An operator who ticked it for one booking
     * has to be told that, in the sentence they read before ticking.
     *
     * AND IT SAYS IT NAMES PEOPLE OUTSIDE THE SELECTED RECORDS (ALP-946). An
     * event-actor lookup is the one read behind this tick that is about no record: the
     * member it names can be anybody an audit event was recorded against. The count is
     * the bound, so the sentence gives it. The label says WHAT is included and not
     * whose, because "the records I selected" stopped being true of it.
     */
    description:
      `Only needed for names, email addresses and typed text — choosing a record is enough for the assistant to read its state. Off by default, and once ticked it stays on for this conversation until you clear it. While it is on, the assistant may read the personal details of every record in a question: the ones you chose, the records directly linked to them, such as the member who owns a booking you picked, and any record found by an exact search. That can name other people: a member's family details include their partner's, parents' and dependents' names, and a booking's party lists its guests. It also covers records you choose later in this conversation. And it allows the assistant to name the member recorded against up to ${DIAGNOSTICS_EVENT_ACTOR_LOOKUP_MAX} audit events per question: someone who is not one of the records you selected, and who may be the person the event was about rather than the person who acted. Without this tick those reads are refused, and the answer says so rather than guessing.`,
    badge: "Personal details: on for this conversation",
    clearLabel: "Clear personal details for this conversation",
  },
  /** The people-search tick (owner decision, #2378 Q2, 11 Aug 2026). */
  search: {
    label: "Let the assistant search for people and records",
    /**
     * IT SAYS THAT THE LISTS CARRY NAMES (#2785 review). The two ticks are
     * independent by design and neither implies the other — but that design only
     * holds up if the operator can see it: leaving the personal-details box unticked
     * while ticking this one produces member lists with real first and last names.
     *
     * AND IT SAYS WHO CHOOSES (ALP-945). With this on, a record found by its exact
     * reference, id or email address joins the question, and the assistant picks
     * which. That is the trade the owner's "GO broader" accepted, as the lane read
     * it (see the header), and it is only an informed one if the checkbox says so.
     * It also says the two bounds: the count, and that a found record follows no
     * links.
     */
    description: `Off by default, and once ticked it stays on for this conversation until you clear it. Leave it off and you choose every record yourself; the assistant can then only read the ones you picked and what is directly linked to them, apart from audit events, and who one was recorded against if the box above is ticked. Tick it and the assistant may also run searches that return lists of members, bookings and payments — and those lists carry names, so this is a separate way for personal details to reach the answer even with the box above unticked. A record it finds by an exact reference, id or email address can then be read too: the assistant decides which, and may look one up from a list or from a record it already found, but at most ${DIAGNOSTICS_CONSENT_SEARCH_JOIN_MAX} join one question.`,
    badge: "Search: on for this conversation",
    clearLabel: "Clear search for this conversation",
  },
  /** The visible text of each badge's clear button; `clearLabel` is its full name. */
  clear: CLEAR,
} as const;
