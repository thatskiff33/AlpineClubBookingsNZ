# File-size allowances for ALP-1095 (secrets that stand before JSON on a line)

file: src/lib/redact-sensitive-json.ts
lines: 951
reason: the text before JSON now goes through the same rules as any other text,
  so the step that applies them has to sit between those rules and the JSON walk
  that calls it. Moving either out would export the rules to a second module,
  which is the second copy this change removes. About half the lines are comments
  that say what an officer and Sentry each get.
