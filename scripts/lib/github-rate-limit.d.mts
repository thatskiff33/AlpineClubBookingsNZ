// #5362: the TypeScript surface of `github-rate-limit.mjs`, imported by its
// TypeScript test. Keep this in step with its `export` statements.
type HeaderReader = { get(name: string): string | null } | null | undefined;
export function isRateLimited(status: number, headers: HeaderReader): boolean;
export function untilResetMs(headers: HeaderReader): number | undefined;
export function requestedWaitMs(headers: HeaderReader): number | undefined;
