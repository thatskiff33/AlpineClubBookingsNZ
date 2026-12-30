import {
  BookingStatus,
  type Prisma,
  type WaitlistCrossLodgeOrder,
} from "@prisma/client";
import { DEFAULT_BOOKING_DEFAULTS } from "@/config/club-settings-defaults";
import { bookingsOverlap } from "@/lib/booking-night-overlap";
import { bookingPromoRedemptions } from "@/lib/booking-promo-redemptions";
import { compareOrdinal } from "@/lib/ordinal-order";

// The waitlist queue order (#5402): who the offer pass considers first, and
// the position a member or officer is shown, both come from this module.
//
// A LEAF, on purpose. It imports no booking writer, no email module and
// neither `waitlist.ts` nor `waitlist-cross-lodge.ts`: the second imports
// `booking-create.ts`, which reads positions from here, so any of those
// imports would close a cycle.

/**
 * Join order, the queue's only ordering: oldest first, `id` breaking an exact
 * `createdAt` tie so the order is total. The offer pass's candidate read and
 * every position read use this, and `compareWaitlistJoinOrder` is the same
 * order in memory.
 *
 * Booking ids are lower-case alphanumeric cuids, for which the database's
 * collation and code-unit order (`compareOrdinal`) agree; that agreement is what
 * keeps the in-memory sort and the SQL `orderBy` from tie-breaking differently.
 */
export const WAITLIST_QUEUE_ORDER_BY: Prisma.BookingOrderByWithRelationInput[] = [
  { createdAt: "asc" },
  { id: "asc" },
];

type NightRange = { checkIn: Date; checkOut: Date };
/** The nights an offer pass is for, with each unbroken run of them when there is a gap between. */
export type FreedNightRange = NightRange & { runs?: readonly NightRange[] };

/**
 * The offer pass's candidate filter: a `WAITLISTED` entry whose nights overlap
 * the range (half-open: a stay checking out on the range's first night does not
 * overlap it), with at least one open destination, own or alternate.
 *
 * #2258: an entry with the "No emails" switch on is NOT a candidate. Making an
 * offer stamps `waitlistOfferExpiresAt` and starts the offer clock; the offer
 * email goes out after commit. If that email were withheld, the offer would run
 * its whole window with the member never told, then lapse via
 * `expireStaleOffers()`, and the admin board would show it as an undeliverable
 * offer email. (An offer holds no capacity, `INV-CAP-011`; the harm is the
 * offer nobody can answer.) Excluding the entry means the clock never starts: the
 * place goes to the next candidate, and the entry rejoins at its original join
 * time when the switch is cleared. It is not counted in anyone's position
 * meanwhile (owner decision, 22 Nov 2026, #5402; `INV-LOCKOUT-060`).
 *
 * ALP-1219: `runs` narrows a range with a gap in it. The one offer of the pass
 * must not go to an entry that waits only for the nights in between.
 */
export function waitlistCandidateWhere(range: FreedNightRange) {
  return {
    status: BookingStatus.WAITLISTED,
    AND: {
      OR: [atOpenLodge, { waitlistAlternateLodges: { some: atOpenLodge } }],
    },
    noEmails: false,
    checkIn: { lt: range.checkOut },
    checkOut: { gt: range.checkIn },
    ...(range.runs && {
      OR: range.runs.map((run) => ({ checkIn: { lt: run.checkOut }, checkOut: { gt: run.checkIn } })),
    }),
  } satisfies Prisma.BookingWhereInput;
}

const atOpenLodge = { lodge: { active: true } } as const;
export const openWaitlistAlternates = { where: atOpenLodge, select: { lodgeId: true } } as const;

/**
 * Whether an entry can be offered at any lodge but its own (ADR-004). One
 * carrying a promo code never is: revalidating a promo at another lodge
 * collides with usage-limit counting of the entry's own redemption, and
 * silently dropping it would quote the member a higher price than they signed
 * up for. Offers at its own lodge are unaffected. The cross-lodge quote refuses
 * by this, and the paused reason reads it, so a screen never promises offers at
 * other lodges to an entry the quote always refuses (ALP-1211).
 */
export function canOfferAtAnotherLodge(entry: {
  promoRedemptions: readonly unknown[];
}): boolean {
  return bookingPromoRedemptions(entry).length === 0;
}

type CrossLodgeOrderDb = Pick<Prisma.TransactionClient, "bookingDefaults">;

/**
 * Club-wide queue-order policy (ADR-004 owner decision 1). A missing settings
 * row falls back to the schema default, so pre-seed databases behave like
 * `OWN_LODGE_FIRST`.
 */
export async function getWaitlistCrossLodgeOrder(
  db: CrossLodgeOrderDb,
): Promise<WaitlistCrossLodgeOrder> {
  const defaults = await db.bookingDefaults.findUnique({
    where: { id: "default" },
    select: { waitlistCrossLodgeOrder: true },
  });
  return (
    defaults?.waitlistCrossLodgeOrder ??
    DEFAULT_BOOKING_DEFAULTS.waitlistCrossLodgeOrder
  );
}

/** What the ordering reads from a queue entry. */
export type WaitlistQueueEntry = {
  id: string;
  lodge: { active: boolean };
  lodgeId: string;
  createdAt: Date;
  waitlistAlternateLodges: ReadonlyArray<{ lodgeId: string }>;
};

/** One queue entry considered at one lodge. */
export type WaitlistOpportunity<T> = {
  candidate: T;
  offerLodgeId: string;
  cross: boolean;
};

/** `WAITLIST_QUEUE_ORDER_BY`, in memory. */
export function compareWaitlistJoinOrder(
  a: Pick<WaitlistQueueEntry, "id" | "createdAt">,
  b: Pick<WaitlistQueueEntry, "id" | "createdAt">,
): number {
  return a.createdAt.getTime() - b.createdAt.getTime() || compareOrdinal(a.id, b.id);
}

/**
 * Only an open home lodge gives a candidate an own-lodge opportunity;
 * a candidate from another lodge that named the freed lodge as an alternate
 * also gets a cross-lodge opportunity there.
 *
 * `candidates` must already be in `WAITLIST_QUEUE_ORDER_BY` order: the
 * own-lodge list keeps the order it is given.
 */
export function splitWaitlistOpportunities<T extends WaitlistQueueEntry>(
  candidates: readonly T[],
  lodges: { freedLodgeId: string; defaultLodgeId: string },
): { own: WaitlistOpportunity<T>[]; cross: WaitlistOpportunity<T>[] } {
  const own = candidates
    .filter((candidate) => candidate.lodge.active)
    .map((candidate) => ({
      candidate,
      offerLodgeId: candidate.lodgeId ?? lodges.defaultLodgeId,
      cross: false,
    }));
  const cross = candidates
    .filter(
      (candidate) =>
        (candidate.lodgeId ?? lodges.defaultLodgeId) !== lodges.freedLodgeId &&
        candidate.waitlistAlternateLodges.some(
          (alternate) => alternate.lodgeId === lodges.freedLodgeId,
        ),
    )
    .map((candidate) => ({
      candidate,
      offerLodgeId: lodges.freedLodgeId,
      cross: true,
    }));
  return { own, cross };
}

/**
 * The order the offer pass walks. Under `OWN_LODGE_FIRST`, every own-lodge
 * opportunity, then every cross-lodge one; under `MERGED`, by `createdAt`, then
 * own-lodge before cross-lodge (so on an exact tie every own-lodge opportunity
 * still comes first, as it did before #5402), then `id`. Among own-lodge
 * opportunities that is exactly `WAITLIST_QUEUE_ORDER_BY`.
 *
 * `crossLodgeOrder` may be `null` only when there are no cross-lodge
 * opportunities, so a caller reads the club setting only when it matters.
 */
export function orderWaitlistOpportunities<T extends WaitlistQueueEntry>(
  opportunities: {
    own: readonly WaitlistOpportunity<T>[];
    cross: readonly WaitlistOpportunity<T>[];
  },
  crossLodgeOrder: WaitlistCrossLodgeOrder | null,
): WaitlistOpportunity<T>[] {
  const { own, cross } = opportunities;
  if (cross.length === 0) return [...own];
  if (crossLodgeOrder === null) {
    throw new Error(
      "The waitlist queue order needs the club's cross-lodge order when a cross-lodge opportunity exists (#5402).",
    );
  }
  return crossLodgeOrder === "MERGED"
    ? [...own, ...cross].sort((a, b) =>
        compareMergedOrder(opportunityPlace(a), opportunityPlace(b)),
      )
    : [...own, ...cross];
}

/** Where one opportunity, waiting or lapsed, stands in the queue. */
type WaitlistOpportunityPlace = { id: string; createdAt: Date; cross: boolean };

function opportunityPlace(
  opportunity: WaitlistOpportunity<WaitlistQueueEntry>,
): WaitlistOpportunityPlace {
  const { id, createdAt } = opportunity.candidate;
  return { id, createdAt, cross: opportunity.cross };
}

/**
 * The `MERGED` order. On an exact tie, own-lodge before cross-lodge, which also
 * puts an entry's own lodge before its own cross-lodge opportunity. Among
 * opportunities of one kind it is `compareWaitlistJoinOrder`.
 */
function compareMergedOrder(
  a: WaitlistOpportunityPlace,
  b: WaitlistOpportunityPlace,
): number {
  return (
    a.createdAt.getTime() - b.createdAt.getTime() ||
    Number(a.cross) - Number(b.cross) ||
    compareOrdinal(a.id, b.id)
  );
}

/**
 * The lodge whose place an offered booking was offered: the one it names
 * (`waitlistOfferedLodgeId`, set only for an offer at another lodge, ADR-004),
 * else its own. An ended offer's pass runs for this lodge, so read it from the
 * row as it was BEFORE the write that clears the offer (ALP-1261).
 */
export function waitlistOfferLodgeId<LodgeId extends string | null>(offer: {
  lodgeId: LodgeId;
  waitlistOfferedLodgeId: string | null;
}): string | LodgeId {
  return offer.waitlistOfferedLodgeId ?? offer.lodgeId;
}

/**
 * One offer that lapsed (#5410): the booking, its join time (its place in the
 * queue, `compareWaitlistJoinOrder`), its own lodge, and the lodge whose place it
 * was offered (`waitlistOfferLodgeId`).
 */
export type WaitlistLapseKey = {
  id: string;
  createdAt: Date;
  lodgeId: string;
  offeredLodgeId: string;
};

const isCrossLodgeLapse = (key: WaitlistLapseKey) =>
  key.offeredLodgeId !== key.lodgeId;

/**
 * The lapses one offer pass is told of: every lapse of the same run, and, from
 * `expireStaleOffers`, the one whose place the pass re-offers (`key`, also in
 * `run`). The daily pass re-offers no one place, so it has no `key`
 * (`INV-CAP-045`).
 */
export type WaitlistLapse = {
  key?: WaitlistLapseKey;
  run: readonly WaitlistLapseKey[];
};

/**
 * Whether a pass must read the club's cross-lodge order: a cross-lodge
 * opportunity is waiting, or the lapse was one. The lapsed entry may have left
 * the queue and taken the only cross-lodge opportunity with it, and where its
 * place was still depends on the setting (ALP-1211).
 */
export function waitlistOffersNeedCrossLodgeOrder(
  opportunities: { cross: readonly unknown[] },
  lapse?: WaitlistLapse,
): boolean {
  return (
    opportunities.cross.length > 0 ||
    (lapse?.key !== undefined && isCrossLodgeLapse(lapse.key))
  );
}

/**
 * The order an offer pass walks: `orderWaitlistOpportunities`, then, for a pass
 * told of lapses, `rotateWaitlistOpportunitiesAfterLapse`. Every caller but
 * `expireStaleOffers` and the daily pass passes none and walks the plain order.
 * `crossLodgeOrder` may be `null` only when `waitlistOffersNeedCrossLodgeOrder`
 * is false.
 */
export function orderWaitlistOffers<T extends WaitlistQueueEntry>(
  opportunities: {
    own: readonly WaitlistOpportunity<T>[];
    cross: readonly WaitlistOpportunity<T>[];
  },
  crossLodgeOrder: WaitlistCrossLodgeOrder | null,
  lapse?: WaitlistLapse,
): WaitlistOpportunity<T>[] {
  if (
    crossLodgeOrder === null &&
    waitlistOffersNeedCrossLodgeOrder(opportunities, lapse)
  ) {
    throw new Error(
      "The waitlist offer pass needs the club's cross-lodge order when a cross-lodge opportunity is waiting or lapsed (#5402, ALP-1211).",
    );
  }
  return rotateWaitlistOpportunitiesAfterLapse(
    orderWaitlistOpportunities(opportunities, crossLodgeOrder),
    crossLodgeOrder,
    lapse,
  );
}

/**
 * #5410 (`INV-CAP-042`): the walk for a pass that re-offers a lapsed place.
 * It starts just after the lapsed opportunity, runs to the end, wraps to the
 * front and reaches the lapsed opportunity last, so everyone else who fits is
 * considered first and a queue of one is still re-offered. Any opportunity of
 * another booking whose offer lapsed in the same run, at any lodge, is moved to
 * just before it: those members have just had their turn too, so two lapsing
 * together cannot pass the places between them while the queue behind waits.
 *
 * The lapsed opportunity itself is matched by booking and offered lodge, so a
 * cross-lodge lapse moves only the opportunity at the offered lodge in its own
 * pass. Under `OWN_LODGE_FIRST` the part it stood in (own-lodge or cross-lodge)
 * is rotated and the other is not, but the lapsed opportunities go after BOTH parts: a
 * member who just lapsed is behind everyone who has not had the offer, opt-ins
 * from other lodges included (owner decision, 23 Nov 2026, #5410). Under
 * `MERGED` the list is one part.
 *
 * The start is the lapsed opportunity's own place in the order, found by
 * comparison, so it is the same when the entry is not in the list at all: its
 * last open destination closed or "No emails" was turned on while the offer stood
 * (ALP-1211). Starting from the front there would offer the place again to
 * those who had their turn before it. With no lapsed place to start after (the
 * daily pass, `INV-CAP-045`), nothing rotates and the run's lapses still go last.
 * Never applied by the position reader:
 * positions (`INV-CAP-041`) do not change when an offer lapses.
 */
function rotateWaitlistOpportunitiesAfterLapse<T extends WaitlistQueueEntry>(
  ordered: readonly WaitlistOpportunity<T>[],
  crossLodgeOrder: WaitlistCrossLodgeOrder | null,
  lapse?: WaitlistLapse,
): WaitlistOpportunity<T>[] {
  if (!lapse) return [...ordered];
  const { key: pivot, run } = lapse;
  const isPivot = (opportunity: WaitlistOpportunity<T>) =>
    opportunity.candidate.id === pivot?.id && opportunity.offerLodgeId === pivot.offeredLodgeId;
  // By booking alone (owner decision, 23 Nov 2026): a member whose offer lapsed
  // in this run is last for every place the run re-offers, at any lodge. The
  // pivot's own booking is left out, so its other opportunity stays in place.
  const isOtherLapse = (opportunity: WaitlistOpportunity<T>) =>
    opportunity.candidate.id !== pivot?.id &&
    run.some((key) => key.id === opportunity.candidate.id);
  const lapsesLast = (all: readonly WaitlistOpportunity<T>[]) => [
    ...all.filter((o) => !isPivot(o) && !isOtherLapse(o)),
    ...all.filter(isOtherLapse),
    ...all.filter(isPivot),
  ];
  if (!pivot) return lapsesLast(ordered);
  const lapsed: WaitlistOpportunityPlace = { ...pivot, cross: isCrossLodgeLapse(pivot) };
  // Within one part every opportunity is of one kind, so the `MERGED` order is
  // that part's order too.
  const startAfterLapsed = (part: readonly WaitlistOpportunity<T>[]) => {
    const start = part.findIndex(
      (o) => compareMergedOrder(opportunityPlace(o), lapsed) > 0,
    );
    return start === -1 ? part : [...part.slice(start), ...part.slice(0, start)];
  };
  const walk =
    crossLodgeOrder === "MERGED"
      ? startAfterLapsed(ordered)
      : [false, true].flatMap((cross) => {
          const part = ordered.filter((o) => o.cross === cross);
          return cross === lapsed.cross ? startAfterLapsed(part) : part;
        });
  // The lapses leave their part for the end of the whole walk (owner decision,
  // 23 Nov 2026): "own lodge first" does not protect a member who just lapsed.
  return lapsesLast(walk);
}

/** What the position reader needs to place a booking in its lodge's queue. */
export type WaitlistPositionKey = {
  id: string;
  lodgeId: string;
  checkIn: Date;
  checkOut: Date;
  createdAt: Date;
};

type WaitlistPositionDb = Pick<
  Prisma.TransactionClient,
  "booking" | "bookingDefaults"
>;

/**
 * Each booking's true place in its own lodge's waitlist queue (#5402): one
 * plus the opportunities the offer pass would consider before the booking's
 * own if a bed freed at its lodge on all of its nights. That counts live,
 * offerable entries (`waitlistCandidateWhere`) at its lodge, overlapping its
 * nights, that joined earlier (`WAITLIST_QUEUE_ORDER_BY`); and under `MERGED`
 * only, entries from other lodges that named its lodge as an alternate and
 * joined earlier.
 *
 * In quote mode each key is placed by the key itself, whatever its status or "No
 * emails" switch: an email path may ask for a booking the offer pass would not
 * consider (one just offered, or silenced). At a deactivated lodge there is no
 * live queue, so a quote gives the place the entry would have if the lodge
 * alone reopened, including opt-ins from closed lodges (ALP-1211). In display
 * mode a key missing from the live queue gets no number;
 * `getDisplayedWaitlistPositions` is the rule for what a screen shows.
 *
 * The number is an upper bound, not a promise: party size and the cross-lodge
 * gates can let a later entry be offered first.
 *
 * Takes no lock (`INV-CAP-041`): a writer passes its own `tx`, after its locks;
 * a reader passes `prisma`. Two or three statements, whatever `keys` holds.
 */
export async function getWaitlistPositions(
  db: WaitlistPositionDb,
  keys: readonly WaitlistPositionKey[],
  mode: "quote" | "display" = "quote",
): Promise<Map<string, number>> {
  const positions = new Map<string, number>();
  if (keys.length === 0) return positions;

  // One read for every key: the envelope of their nights, every entry that
  // joined no later than the latest of them, at their lodges or naming one of
  // their lodges as an alternate. Each key then keeps only what overlaps it.
  const lodgeIds = Array.from(new Set(keys.map((key) => key.lodgeId)));
  const candidates = waitlistCandidateWhere({
    checkIn: new Date(Math.min(...keys.map((key) => key.checkIn.getTime()))),
    checkOut: new Date(Math.max(...keys.map((key) => key.checkOut.getTime()))),
  });
  const queue = await db.booking.findMany({
    where: {
      ...candidates,
      AND: mode === "quote" ? {} : candidates.AND,
      createdAt: {
        lte: new Date(Math.max(...keys.map((key) => key.createdAt.getTime()))),
      },
      OR: [
        { lodgeId: { in: lodgeIds } },
        { waitlistAlternateLodges: { some: { lodgeId: { in: lodgeIds } } } },
      ],
    },
    select: {
      id: true,
      lodgeId: true,
      checkIn: true,
      checkOut: true,
      createdAt: true,
      lodge: { select: { active: true } },
      waitlistAlternateLodges: { select: { lodgeId: true } },
    },
    orderBy: WAITLIST_QUEUE_ORDER_BY,
  });

  let crossLodgeOrder: WaitlistCrossLodgeOrder | null = null;
  for (const key of keys) {
    // The key's own alternates never matter: its lodge is the freed lodge.
    const target: WaitlistQueueEntry = {
      id: key.id,
      lodge: { active: true },
      lodgeId: key.lodgeId,
      createdAt: key.createdAt,
      waitlistAlternateLodges: [],
    };
    // In the read's own order, the target in its row's place when the read
    // returned it, otherwise inserted by the same order in memory.
    const entries: WaitlistQueueEntry[] = [];
    for (const entry of queue) {
      if (entry.id === key.id) {
        if (mode === "quote" || entry.lodge.active) entries.push(target);
      } else if (bookingsOverlap(entry, key)) {
        entries.push(mode === "quote" && entry.lodgeId === key.lodgeId
          ? { ...entry, lodge: { active: true } }
          : entry);
      }
    }
    if (!entries.includes(target)) {
      if (mode === "display") continue;
      const at = entries.findIndex(
        (entry) => compareWaitlistJoinOrder(target, entry) < 0,
      );
      entries.splice(at === -1 ? entries.length : at, 0, target);
    }

    const split = splitWaitlistOpportunities(entries, {
      freedLodgeId: key.lodgeId,
      // `Booking.lodgeId` is NOT NULL, so the offer pass's null fallback never
      // applies to a row read here.
      defaultLodgeId: key.lodgeId,
    });
    if (split.cross.length > 0 && crossLodgeOrder === null) {
      crossLodgeOrder = await getWaitlistCrossLodgeOrder(db);
    }
    const ordered = orderWaitlistOpportunities(
      split,
      split.cross.length > 0 ? crossLodgeOrder : null,
    );

    let ahead = 0;
    for (const opportunity of ordered) {
      if (opportunity.candidate === target && !opportunity.cross) break;
      if (opportunity.offerLodgeId === key.lodgeId) ahead += 1;
    }
    positions.set(key.id, ahead + 1);
  }
  return positions;
}

/** One booking's place, for a writer quoting it in an email or audit row. */
export async function getWaitlistPositionOf(
  db: WaitlistPositionDb,
  key: WaitlistPositionKey,
): Promise<number> {
  return (await getWaitlistPositions(db, [key])).get(key.id)!;
}

/**
 * Whether a booking's own state lets a screen show it a waitlist position: only
 * a `WAITLISTED` entry with emails on. An offered entry shows its offer
 * instead, and a silenced one ("No emails" on) shows no number (owner decision,
 * 22 Nov 2026, #5402). The lodge must be active too, which
 * `getDisplayedWaitlistPositions` reads from the live queue.
 */
export function isWaitlistPositionShown(row: {
  status: BookingStatus;
  noEmails: boolean;
}): boolean {
  return row.status === BookingStatus.WAITLISTED && !row.noEmails;
}

/**
 * Why a waiting entry has no own-lodge number: "No emails" is on, or its own
 * lodge is deactivated. `silenced` is given when both are true.
 * `alternates_only` means it named an open lodge and can be offered elsewhere
 * (`canOfferAtAnotherLodge`). It is not a promise: that lodge's access and rates
 * are checked only when a bed frees, so the wording is "may".
 */
export type WaitlistPausedReason = "silenced" | "lodge_deactivated" | "alternates_only";

/** What a screen shows for one entry. */
export type DisplayedWaitlistPosition = {
  position: number | null;
  /**
   * Set only for a known reason. `position` can be `null` without it (an
   * offered entry, or one that changed between the caller's read and this one):
   * a screen then shows its ordinary text and no number.
   */
  pausedReason: WaitlistPausedReason | null;
};

/**
 * Show a number only for entries still in the live queue. In particular,
 * never insert a hypothetical position for a lodge that has closed.
 *
 * The reason a waiting entry has no number is read from the entry itself, never
 * inferred from the missing number: the caller's row can be older than the queue
 * read here (ALP-1211).
 */
export async function getDisplayedWaitlistPositions(
  db: WaitlistPositionDb,
  rows: readonly (WaitlistPositionKey & {
    status: BookingStatus;
    noEmails: boolean;
  })[],
): Promise<Map<string, DisplayedWaitlistPosition>> {
  const positions = await getWaitlistPositions(
    db,
    rows.filter(isWaitlistPositionShown),
    "display",
  );
  const reasons = await readWaitlistPausedReasons(
    db,
    rows
      .filter(
        (row) =>
          row.status === BookingStatus.WAITLISTED && !positions.has(row.id),
      )
      .map((row) => row.id),
  );
  return new Map(
    rows.map((row) => [
      row.id,
      {
        position: positions.get(row.id) ?? null,
        pausedReason: reasons.get(row.id) ?? null,
      },
    ]),
  );
}

async function readWaitlistPausedReasons(
  db: Pick<WaitlistPositionDb, "booking">,
  ids: string[],
): Promise<Map<string, WaitlistPausedReason>> {
  const reasons = new Map<string, WaitlistPausedReason>();
  if (ids.length === 0) return reasons;
  const entries = await db.booking.findMany({
    where: { id: { in: ids }, status: BookingStatus.WAITLISTED },
    select: {
      id: true,
      noEmails: true,
      lodge: { select: { active: true } },
      waitlistAlternateLodges: openWaitlistAlternates,
      promoRedemptions: { select: { id: true } },
    },
  });
  for (const entry of entries) {
    if (entry.noEmails) reasons.set(entry.id, "silenced");
    else if (!entry.lodge.active) {
      const elsewhere = entry.waitlistAlternateLodges.length > 0 && canOfferAtAnotherLodge(entry);
      reasons.set(entry.id, elsewhere ? "alternates_only" : "lodge_deactivated");
    }
  }
  return reasons;
}

/**
 * Both forms of the place an entry holds as a writer puts it back on the
 * waitlist: `quoted` for the member's email and the audit row, `shown` for the
 * officer's screen (`null` when silenced or at a deactivated lodge).
 */
export async function getReturnedWaitlistPosition(
  db: WaitlistPositionDb,
  key: WaitlistPositionKey & { noEmails: boolean },
): Promise<{ quoted: number; shown: number | null }> {
  const quoted = await getWaitlistPositionOf(db, key);
  const shown = await getDisplayedWaitlistPositions(db, [
    { ...key, status: BookingStatus.WAITLISTED },
  ]);
  return { quoted, shown: shown.get(key.id)?.position ?? null };
}
