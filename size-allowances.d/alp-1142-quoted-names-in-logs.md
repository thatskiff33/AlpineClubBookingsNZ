# File-size allowances for ALP-1142 (quoted names and joined values on a line)

file: src/lib/redact-sensitive-json.ts
lines: 1309
reason: these adjust rules that already stand here and add one that runs after them all.
  Their order decides what is hidden, so in a module of their own they would be a second
  place that says what a log line may hold.
