# Size allowances for #4809 (Club settings: setup pages and wizards)

file: src/lib/auth.ts
lines: 788
reason: one import line, so the Google verify callback returns to Google
  sign-in setup's adminHref instead of a second copy of its path. The
  callback has to build that address where it returns it; moving the import
  elsewhere would only add a wrapper module around one call.
