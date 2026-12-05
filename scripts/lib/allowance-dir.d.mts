export const ALLOWANCE_DIR: string;
export function isSafeAllowanceName(name: unknown): boolean;
export function isReservedAllowanceName(name: unknown): boolean;
export function retirablePathProblem(path: unknown, dirname: string): "path" | "filename" | null;
