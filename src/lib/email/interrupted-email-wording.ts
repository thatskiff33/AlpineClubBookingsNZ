import { CHECK_FOR_A_NEWER_COPY } from "./withheld-next-step";

/**
 * Why the stranded-email sweep stopped an email the app was sending when it
 * stopped (#5298, `INV-INT-043`), and so what officers are told
 * (`adminEmailInterruptedTemplate`):
 *
 *   unconfirmed  it may have reached the mail server, so the recipient may
 *                already have it. An officer who re-sent it could make it two.
 *                Still true, and said again, when that re-send fails (ALP-1121).
 *   never_sent   it had not reached the mail server, and no copy was kept.
 */
export type InterruptedEmailOutcome = "unconfirmed" | "never_sent";

/** What is known of such an email: the one sentence, whichever screen or email says it (`INV-SSOT-001`). */
export const mayOrMayNotHaveBeenDelivered = (email = "this email") =>
  `The app stopped while it was sending ${email}, so it may or may not have been delivered.`;

/** What to do before a second copy goes, and why: `who` to ask, and `before` what. */
export const checkBeforeSendingAgain = (who: string, before: string) =>
  `Check with ${who} before ${before}: if it did arrive, they would get it twice.`;

/** ALP-1141: a second copy was stopped, and the message is now the officer's to pass on. */
export const EARLIER_COPY_MAY_HAVE_ARRIVED =
  "An earlier copy may already have arrived, so ask the member whether they have it before you pass it on.";

/**
 * The alert's title, what became of the email, and what to do about it: its
 * `{{interruptedLabel}}`, `{{interruptedOutcome}}` and `{{interruptedWhatToDo}}`
 * tokens. A club's own subject must carry the first, and its body the other two.
 * The sweep also stores the `unconfirmed` three as the row's error (`handover.ts`).
 */
export const INTERRUPTED_EMAIL_WORDING: Record<
  InterruptedEmailOutcome,
  { label: string; outcome: string; whatToDo: string }
> = {
  unconfirmed: {
    label: "Email delivery not confirmed",
    outcome: `${mayOrMayNotHaveBeenDelivered()} It will not be sent again automatically.`,
    whatToDo: checkBeforeSendingAgain("the recipient", "you press Try again in the email review queue"),
  },
  never_sent: {
    label: "Email delivery permanently failed",
    outcome:
      "This email was never sent: the app stopped before handing it to the mail server, and no copy was kept to send again.",
    whatToDo: CHECK_FOR_A_NEWER_COPY,
  },
};
