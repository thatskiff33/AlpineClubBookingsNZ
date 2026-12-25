# File-size allowances for ALP-1104 (more forms a credential takes on a line)

file: src/lib/redact-sensitive-json.ts
lines: 1000
reason: the rule for a Basic authorisation value belongs beside the Bearer rule it
  matches, and has to run after it. In a module of its own it would be a second
  place that says what a log line may hold. About half the lines are comments that
  say which ordinary words stay readable and why.
