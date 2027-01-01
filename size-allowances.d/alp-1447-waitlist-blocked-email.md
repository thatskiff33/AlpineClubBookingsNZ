# File-size allowances for ALP-1447

file: src/lib/waitlist-cross-lodge.ts
lines: 1005
reason: the refused accept's return has to record the member's email in the same
  transaction as the return, so its helper takes the refusal and hands the notice
  back. The recording and the sending are in `waitlist-refusal-notices.ts`.
