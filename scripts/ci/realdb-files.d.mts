export declare const QUARANTINE_FILE: string;
export declare function findRealdbFiles(repoRoot?: string): string[];
export declare function readQuarantine(repoRoot?: string): string[];
export declare function realdbFilesToRun(repoRoot?: string): string[];
export declare function parseRealdbShard(value: string | undefined): { index: number; total: number };
export declare const UNMEASURED_FILE_SECONDS: number;
export declare function dealRealdbShards(
  files: readonly string[],
  total: number,
  seconds?: Readonly<Record<string, number>>,
): Array<{ files: string[]; seconds: number }>;
export declare function realdbFilesForShard(shard: { index: number; total: number }, repoRoot?: string): string[];
export declare function realdbFilesForArgs(argv: readonly string[], repoRoot?: string): string[];
