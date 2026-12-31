import { ViewOnlyActionButton } from "@/components/admin/view-only-action";
import { UncoveredNightsList } from "@/components/uncovered-nights-list";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import type { DeskQuestion, GivenAnswer } from "../_hooks/use-desk-questions";

/**
 * The one question the last Confirm or draft was refused with, and the button
 * that answers it. The words are an alert because a second question can take the
 * place of the first, and of the button that was just pressed.
 */
export function DeskQuestionPanel({
  question,
  reason,
  onReasonChange,
  canEdit,
  disabled,
  onAnswer,
  ancestorRendersViewOnlyBanner = false,
}: {
  question: DeskQuestion;
  reason: string;
  onReasonChange: (reason: string) => void;
  canEdit: boolean | undefined;
  disabled: boolean;
  onAnswer: (given: GivenAnswer) => void;
  /** The page's banner already says why a view-only admin cannot press these. */
  ancestorRendersViewOnlyBanner?: boolean;
}) {
  const changed = question.changed && (
    <p className="mt-2 font-medium">This has changed since you answered. Check it and answer again.</p>
  );
  const givenReason = reason.trim();
  return (
    <div className="rounded-md border border-warning-6 bg-warning-3 p-4 text-sm text-warning-11">
      {question.kind === "capacity" ? (
        <>
          <div key="capacity" role="alert">
            <p className="font-medium">Some nights are over lodge capacity</p>
            {changed}
            <ul className="mt-2 list-disc pl-5">
              {question.nights.map((night) => (
                <li key={night.date}>
                  {night.date}: {Math.abs(night.availableBeds)} over capacity
                </li>
              ))}
            </ul>
          </div>
          <ViewOnlyActionButton
            canEdit={canEdit}
            describeReason={!ancestorRendersViewOnlyBanner}
            className="mt-3"
            variant="destructive"
            disabled={disabled}
            onClick={() => onAnswer({ question, answer: { confirmOverCapacity: true } })}
          >
            Confirm over-capacity and create
          </ViewOnlyActionButton>
        </>
      ) : (
        <>
          <div key={question.kind} role="alert">
            <p className="font-medium">
              {question.kind === "supervision"
                ? "A child is staying with no adult"
                : "No adult member is staying with these guests"}
            </p>
            {changed}
            {question.kind === "supervision" && question.children.length > 0 ? (
              <UncoveredNightsList id="desk-question-nights" className="mt-2" childNights={question.children} />
            ) : (
              <p className="mt-2">{question.message}</p>
            )}
            {question.kind === "supervision" && question.hosting && <p className="mt-2">{question.hosting}</p>}
            <p className="mt-2">
              You can still {question.press.action === "draft" ? "save this draft" : "make this booking"}. Say why it
              is alright. Your reason and your name are recorded against the booking, so the club can see later who
              accepted it.
              {question.kind === "supervision" && " The member can read this reason on their booking."}
            </p>
          </div>
          <Label htmlFor="desk-question-reason" className="mt-3 block">
            Reason
          </Label>
          <Textarea
            id="desk-question-reason"
            aria-describedby={
              question.kind === "supervision" && question.children.length > 0 ? "desk-question-nights" : undefined
            }
            className="mt-1 bg-card"
            rows={3}
            maxLength={500}
            value={reason}
            onChange={(e) => onReasonChange(e.target.value)}
            placeholder={
              question.kind === "supervision"
                ? "e.g. Their aunt is staying on another booking and will look after them"
                : "e.g. Long-standing family friends of the club, known to the committee"
            }
          />
          <ViewOnlyActionButton
            canEdit={canEdit}
            describeReason={!ancestorRendersViewOnlyBanner}
            className="mt-3"
            disabled={disabled || givenReason.length === 0}
            onClick={() =>
              onAnswer(
                question.kind === "supervision"
                  ? {
                      question,
                      answer: {
                        adultSupervisionReason: givenReason,
                        ...(question.hosting ? { adultMemberHostingReason: givenReason } : {}),
                      },
                    }
                  : { question, answer: { adultMemberHostingReason: givenReason } },
              )
            }
          >
            {question.press.action === "draft"
              ? "Record the reason and save the draft"
              : "Record the reason and create"}
          </ViewOnlyActionButton>
        </>
      )}
    </div>
  );
}
