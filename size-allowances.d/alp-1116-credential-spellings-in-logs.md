# File-size allowances for ALP-1116 (more spellings of a credential on a line)

file: src/lib/redact-sensitive-json.ts
lines: 1276
reason: these widen rules that already stand here, and their order among the others
  decides what is hidden. In a module of their own they would be a second place that
  says what a log line may hold. The names themselves moved out, to the key lists.
