// #5675: the TypeScript surface of the one export a TypeScript test imports from
// `check-image-pins.mjs`, which stays JavaScript because the CI gate runs it with
// a bare `node`. Keep this in step with its `export` statement.
export function shellImagePinProblems(source: string): string[];
