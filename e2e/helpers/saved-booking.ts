import { type Prisma, PrismaClient } from "@prisma/client";

import { createPrismaPgAdapter } from "../../src/lib/prisma-adapter";

const SAVED_BOOKING_SELECT = {
  memberId: true,
  createdById: true,
  hasNonMembers: true,
  finalPriceCents: true,
  guests: {
    select: { id: true, memberId: true, isMember: true, consentStatus: true },
    orderBy: { id: "asc" },
  },
} as const satisfies Prisma.BookingSelect;

type SavedBooking = Prisma.BookingGetPayload<{ select: typeof SAVED_BOOKING_SELECT }>;

/**
 * Read what a create saved, from the isolated E2E PostgreSQL database.
 *
 * A create answers with the booking's id and status only (`INV-LOCKOUT-066`), so
 * a spec that proves whose booking it is, who created it, its price or a guest's
 * consent reads the row. Read-only, like `rate-limit-counter.ts`.
 *
 * `E2E_DATABASE_URL` is exported only by `scripts/e2e-stack.sh`; absent, this
 * throws rather than reach a developer or shared database.
 */
export async function readSavedBooking(id: string): Promise<SavedBooking> {
  const url = process.env.E2E_DATABASE_URL;
  if (!url) {
    throw new Error(
      "E2E_DATABASE_URL is not set. Reading a saved booking must run through " +
        "scripts/e2e-stack.sh against an isolated staging database.",
    );
  }

  const prisma = new PrismaClient<Prisma.PrismaClientOptions>({ adapter: createPrismaPgAdapter(url) });
  try {
    return await prisma.booking.findUniqueOrThrow({ where: { id }, select: SAVED_BOOKING_SELECT });
  } finally {
    await prisma.$disconnect();
  }
}
