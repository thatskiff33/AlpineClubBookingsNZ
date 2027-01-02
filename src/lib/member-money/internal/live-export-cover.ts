import type { Prisma } from "@prisma/client";

/**
 * Cover that is LIVE: no release ends its manifest's coverage. The one
 * condition every "is this already covered?" read puts on the covering manifest
 * (`INV-SSOT`, #5724). A read that leaves it out takes cover already ended for
 * cover that stands, and leaves the replacement document's debt uncovered.
 */
export const LIVE_COVER_MANIFEST = { release: { is: null } } as const satisfies Prisma.MemberMoneyExportManifestWhereInput;
