import type { BookingWizardStep } from "@/components/book/booking-wizard-types";

/** The wizard's steps in order, with the one the member is on marked and announced. */
export function BookingProgress({
  step,
  requiresAdminReview,
}: {
  step: BookingWizardStep;
  requiresAdminReview: boolean;
}) {
  const wizardSteps: Array<{ id: BookingWizardStep; label: string }> = [
    { id: "dates", label: "Select Dates" },
    { id: "guests", label: "Add Guests" },
    { id: "review", label: "Review & Confirm" },
    { id: "pay", label: requiresAdminReview ? "Admin Review" : "Pay" },
  ];
  const activeStepIndex = wizardSteps.findIndex((item) => item.id === step);

  return (
    <nav aria-label="Booking progress">
      <ol className="flex items-center gap-2 text-sm">
        {wizardSteps.map((wizardStep, index) => {
          const isActive = wizardStep.id === step;
          return (
            <li key={wizardStep.id} className="flex items-center gap-2">
              {index > 0 && (
                <span aria-hidden="true" className="text-muted-foreground">
                  &rarr;
                </span>
              )}
              <span
                aria-current={isActive ? "step" : undefined}
                className={isActive ? "app-step-active" : "text-muted-foreground"}
              >
                {index + 1}. {wizardStep.label}
                {isActive && <span className="sr-only"> (current step)</span>}
              </span>
            </li>
          );
        })}
      </ol>
      {/* Announce step transitions to screen readers, which otherwise get no
          signal when a step auto-advances and its focus target unmounts. */}
      <p aria-live="polite" className="sr-only">
        Step {activeStepIndex + 1} of {wizardSteps.length}:{" "}
        {wizardSteps[activeStepIndex]?.label}
      </p>
    </nav>
  );
}
