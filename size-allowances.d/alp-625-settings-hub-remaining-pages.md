# Size allowances for #4809 (Club settings: the remaining nine pages)

file: src/instrumentation.node.ts
lines: 1724
reason: one line that loads the admin hub registry beside the logger, inside
  the non-production branch, so the two boot log sentences name Environment
  Safety's adminHref instead of a second copy of its path. The sentences are
  built where they are logged; a wrapper module around one call would only
  move the import.

function: src/instrumentation.node.ts#register
lines: 1666
reason: the same one line, inside `register`'s non-production branch, where
  the logger it sits beside is loaded. Splitting the 1665-line function is a
  refactor of its own, out of scope for a page move.
