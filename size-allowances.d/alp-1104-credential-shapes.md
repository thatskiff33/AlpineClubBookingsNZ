# File-size allowances for ALP-1104 (more forms a credential takes on a line)

file: src/lib/redact-sensitive-json.ts
lines: 1078
reason: the rules for a Basic authorisation value and for JSON given as a credential
  belong beside the Bearer rule, and their order among the others matters. In a
  module of their own they would be a second place that says what a log line may
  hold. About half the lines are comments that say which ordinary words stay
  readable and why.
