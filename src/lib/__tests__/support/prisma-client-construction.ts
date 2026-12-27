/**
 * How this repository spells `new PrismaClient(…)`, for the tests that look for
 * it in source text (ALP-1209).
 */

/**
 * Regex source: the type arguments that may stand between a class name and its
 * `(`. A `;` ends the search except inside braces, where it separates the
 * members of an object type, up to three levels deep.
 */
export const TYPE_ARGUMENTS = String.raw`(?:<(?:[^;{}]|\{(?:[^{}]|\{(?:[^{}]|\{[^{}]*\})*\})*\})*?>\s*)?`;

/**
 * The type argument every client is built with.
 *
 * Without it TypeScript infers the options from the object passed in, so the
 * new client's type is not the plain `PrismaClient` it is then stored as.
 * TypeScript answers whether one fits the other by comparing the whole
 * generated client, member by member, and keeps every type it makes on the way.
 * `src/lib/audit-retention.ts` alone made 1.5 million types that way, in over
 * 2 GB, and makes 27,000 in 0.8 GB with the argument written.
 */
export const CLIENT_OPTIONS_ARGUMENT = "Prisma.PrismaClientOptions";
