"use client"

import { useEffect, useId, useRef, useState } from "react"

import { ViewOnlyActionButton } from "@/components/admin/view-only-action"
import { Button } from "@/components/ui/button"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import { Radio } from "@/components/ui/radio"
import { DEFAULT_WAITLIST_MINIMUM_STAY_BASIS } from "@/config/club-settings-defaults"
import { useAdminAreaEditAccess } from "@/hooks/use-admin-area-edit-access"
import {
  loadRefusalFromResponse,
  saveRefusalFromResponse,
  useSectionEditState,
} from "@/hooks/use-section-edit-state"
import {
  WAITLIST_MINIMUM_STAY_BASES,
  isWaitlistMinimumStayBasis,
  type WaitlistMinimumStayBasisValue as Basis,
} from "@/lib/waitlist-minimum-stay-bases"
import { PolicyFeedback } from "./policy-feedback"

const ENDPOINT = "/api/admin/booking-policies/waitlist-minimum-stay"
const LOAD_FAILED = "Could not load the waitlist setting."
const SAVE_FAILED = "Failed to save"
const VIEW_FORBIDDEN =
  "Your admin role cannot view this waitlist setting. Bookings view access is required. Refresh the page to see the latest permissions."

interface WaitlistStayDraft {
  /** Null (a lodge only) follows the club's setting. */
  basis: Basis | null
  /** The compare-and-swap token; null while no row is stored for this scope. */
  version: number | null
  /** The club's present answer, shown to a lodge that follows it. */
  clubBasis: Basis
}

const LABELS: Record<Basis, string> = {
  NIGHTS_ASKED_FOR: "The nights they asked for",
  NIGHTS_LEFT: "The nights that are left",
}

const OUTCOMES: Record<Basis, string> = {
  NIGHTS_ASKED_FOR: "They are still offered the nights that are left.",
  NIGHTS_LEFT:
    "If those are too few, they are passed over and the next person is tried.",
}

function clubAnswerSentence(basis: Basis): string {
  const label = LABELS[basis]
  return `The club's setting now: ${label.charAt(0).toLowerCase()}${label.slice(1)}.`
}

/** The choices at a scope. The club's list names the built-in answer; a lodge may follow the club. */
function choicesFor(
  scopeLodgeId: string | null,
  clubBasis: Basis,
): Array<{ basis: Basis | null; label: string; detail: string }> {
  const answers = WAITLIST_MINIMUM_STAY_BASES.map(
    (basis) => ({
      basis,
      label:
        scopeLodgeId === null && basis === DEFAULT_WAITLIST_MINIMUM_STAY_BASIS
          ? `${LABELS[basis]} (default)`
          : LABELS[basis],
      detail: OUTCOMES[basis],
    }),
  )
  return scopeLodgeId === null
    ? answers
    : [
        {
          basis: null,
          label: "Use the club's setting",
          detail: clubAnswerSentence(clubBasis),
        },
        ...answers,
      ]
}

/** Accept only a complete answer: a card that guessed could save the guess. */
async function readAnswer(response: Response): Promise<WaitlistStayDraft> {
  const body = (await response.json()) as Record<string, unknown> | null
  if (
    !body ||
    !(body.basis === null || isWaitlistMinimumStayBasis(body.basis)) ||
    !isWaitlistMinimumStayBasis(body.clubBasis) ||
    !Number.isInteger(body.version) ||
    typeof body.configured !== "boolean"
  ) {
    throw new Error("Unreadable waitlist setting")
  }
  return {
    basis: body.basis,
    version: body.configured ? (body.version as number) : null,
    clubBasis: body.clubBasis,
  }
}

/**
 * Which nights the minimum stay counts once a waiting member's first night has
 * passed (`INV-CAP-044`). Mounted once per scope: the page keys it on the lodge,
 * so a snapshot can only belong to the scope on screen.
 */
export function WaitlistMinimumStayCard({
  scopeLodgeId,
  track,
  ancestorRendersViewOnlyBanner = false,
}: {
  /** Null for the club-wide answer. */
  scopeLodgeId: string | null
  /** Run a write with the scope select disabled until its outcome is on screen. */
  track: <T>(write: () => Promise<T>) => Promise<T>
  ancestorRendersViewOnlyBanner?: boolean
}) {
  const canEdit = useAdminAreaEditAccess("bookings")
  const idPrefix = useId()
  // `save` cannot close over the hook state it helps create, and a 409 has to
  // pull the current row.
  const reloadRef = useRef<() => Promise<void>>(async () => {})
  const [stale, setStale] = useState(false)

  const section = useSectionEditState<WaitlistStayDraft>({
    load: async (signal) => {
      const res = await fetch(
        scopeLodgeId
          ? `${ENDPOINT}?lodgeId=${encodeURIComponent(scopeLodgeId)}`
          : ENDPOINT,
        { signal },
      )
      if (!res.ok) {
        throw await loadRefusalFromResponse(res, LOAD_FAILED, VIEW_FORBIDDEN)
      }
      const answer = await readAnswer(res)
      if (!signal.aborted) setStale(false)
      return answer
    },
    save: (draft) =>
      track(async () => {
        const res = await fetch(ENDPOINT, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            basis: draft.basis,
            ...(draft.version === null ? {} : { version: draft.version }),
            ...(scopeLodgeId ? { lodgeId: scopeLodgeId } : {}),
          }),
        })
        if (!res.ok) {
          const refusal = await saveRefusalFromResponse(res, SAVE_FAILED)
          if (res.status === 409) {
            setStale(true)
            await reloadRef.current()
          }
          throw refusal
        }
        return readAnswer(res)
      }),
    successMessage: "Waitlist setting saved",
    loadErrorFallback: LOAD_FAILED,
    saveErrorFallback: SAVE_FAILED,
    isDirty: (draft, saved) => draft.basis !== saved.basis,
  })
  const { editing, saving, dirty } = section
  const draft = stale ? null : section.draft

  useEffect(() => {
    reloadRef.current = section.reload
  })

  const choices = draft ? choicesFor(scopeLodgeId, draft.clubBasis) : []
  const chosen = choices.find((choice) => choice.basis === draft?.basis)

  return (
    <div>
      <PolicyFeedback
        error={stale ? (section.loading ? "" : LOAD_FAILED) : section.error}
        success={section.success}
        onClearError={() => section.setError("")}
        onClearSuccess={() => section.setSuccess("")}
      />
      <Card {...section.sectionRegionProps}>
        <CardHeader>
          <div className="flex items-center justify-between gap-4">
            <CardTitle headingLevel={2} {...section.titleProps}>
              Waitlist: when a night has passed
            </CardTitle>
            {draft && !editing ? (
              <ViewOnlyActionButton
                canEdit={canEdit}
                describeReason={!ancestorRendersViewOnlyBanner}
                variant="outline"
                size="sm"
                onClick={section.startEditing}
                {...section.editTriggerProps}
              >
                Edit
              </ViewOnlyActionButton>
            ) : null}
          </div>
          <CardDescription>
            Someone on the waitlist may have fewer nights left than they asked
            for. Which nights count towards the minimum stay?
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {section.loading ? (
            <p className="text-sm text-muted-foreground">
              Loading the waitlist setting...
            </p>
          ) : null}
          {!section.loading && !draft ? (
            <Button variant="outline" onClick={() => void section.reload()}>
              Try again
            </Button>
          ) : null}
          {chosen && !editing ? (
            <div className="text-sm">
              <p className="font-medium">{chosen.label}</p>
              <p className="text-muted-foreground">{chosen.detail}</p>
            </div>
          ) : null}
          {draft && editing ? (
            <fieldset className="space-y-3" disabled={saving}>
              <legend className="sr-only">
                Which nights count towards the minimum stay
              </legend>
              {choices.map((choice) => (
                <label
                  key={choice.basis ?? "club"}
                  htmlFor={`${idPrefix}-${choice.basis ?? "club"}`}
                  className="flex items-start gap-3 rounded-md border p-3"
                >
                  <Radio
                    id={`${idPrefix}-${choice.basis ?? "club"}`}
                    className="mt-0.5"
                    name="waitlist-minimum-stay-basis"
                    checked={draft.basis === choice.basis}
                    onChange={() => section.setDraft({ basis: choice.basis })}
                  />
                  <span className="text-sm">
                    <span className="font-medium">{choice.label}</span>
                    <span className="block text-muted-foreground">
                      {choice.detail}
                    </span>
                  </span>
                </label>
              ))}
            </fieldset>
          ) : null}
          {draft ? (
            <p className="rounded-md bg-muted p-3 text-sm">
              Example. Sam asked for three nights and one has passed. With a
              three-night minimum, &quot;The nights they asked for&quot; offers Sam
              the 2 nights left. &quot;The nights that are left&quot; passes Sam over
              and tries the next person.
            </p>
          ) : null}
          {draft && editing ? (
            <div className="flex space-x-3">
              <ViewOnlyActionButton
                canEdit={canEdit}
                describeReason={!ancestorRendersViewOnlyBanner}
                onClick={() => void section.save()}
                disabled={!dirty || saving}
              >
                {saving ? "Saving..." : "Save"}
              </ViewOnlyActionButton>
              <Button
                variant="outline"
                onClick={section.cancelEditing}
                disabled={saving}
              >
                Cancel
              </Button>
            </div>
          ) : null}
        </CardContent>
      </Card>
    </div>
  )
}
