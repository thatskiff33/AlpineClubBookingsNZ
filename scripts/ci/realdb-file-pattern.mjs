// What makes a test file a real-PostgreSQL one. A module of its own, importing
// nothing, because `vitest.setup.ts` loads it for every test (ALP-1073).

export const REALDB_FILE = /\.realdb\.test\.[cm]?[jt]sx?$/;
