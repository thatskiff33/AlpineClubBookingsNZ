/**
 * How this repository spells `new PrismaClient(…)`, for the tests that look for
 * it in source text (ALP-1209).
 */

/** Regex source: the type arguments that may stand between a class name and its `(`. */
export const TYPE_ARGUMENTS = String.raw`(?:<[^;]*?>\s*)?`;

/**
 * The type argument every client is built with.
 *
 * Without it TypeScript infers the options from the object passed in, so the
 * new client's type is not the plain `PrismaClient` it is then stored as.
 * TypeScript answers whether one fits the other by comparing the whole
 * generated client, member by member, and keeps every type it makes on the way.
 * `src/lib/audit-retention.ts` alone took 3.0 GB and 15 seconds to check that
 * way, and 0.8 GB and one second with the argument written.
 */
export const CLIENT_OPTIONS_ARGUMENT = "Prisma.PrismaClientOptions";
