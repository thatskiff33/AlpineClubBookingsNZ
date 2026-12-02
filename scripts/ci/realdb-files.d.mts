// Types for realdb-files.mjs (#4458, shards #5670).
export declare const REALDB_FILE: RegExp;
export declare const QUARANTINE_FILE: string;
export declare function findRealdbFiles(repoRoot?: string): string[];
export declare function readQuarantine(repoRoot?: string): string[];
export declare function realdbFilesToRun(repoRoot?: string): string[];
export declare function parseRealdbShard(value: string | undefined): { index: number; total: number };
export declare function dealRealdbShard(files: readonly string[], shard: { index: number; total: number }): string[];
export declare function realdbFilesForShard(shard: { index: number; total: number }, repoRoot?: string): string[];
export declare function realdbFilesForArgs(argv: readonly string[], repoRoot?: string): string[];
