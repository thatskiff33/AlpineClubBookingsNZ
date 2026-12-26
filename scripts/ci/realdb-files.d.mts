// Types for realdb-files.mjs (#4458, shards #5670, own-job files ALP-1137).
export declare const REALDB_FILE: RegExp;
export declare const QUARANTINE_FILE: string;
export declare const RACE_PROTOCOL_JOB_ID: string;
export declare const OWN_JOB_FILES: ReadonlyArray<{ readonly file: string; readonly job: string }>;
export declare function findRealdbFiles(repoRoot?: string): string[];
export declare function readQuarantine(repoRoot?: string): string[];
export declare function realdbFilesToRun(repoRoot?: string): string[];
export declare function realdbFilesForJob(job: string): string[];
export declare function parseRealdbShard(value: string | undefined): { index: number; total: number };
export declare function dealRealdbShard(files: readonly string[], shard: { index: number; total: number }): string[];
export declare function realdbFilesForShard(shard: { index: number; total: number }, repoRoot?: string): string[];
export declare function realdbFilesForArgs(argv: readonly string[], repoRoot?: string): string[];
