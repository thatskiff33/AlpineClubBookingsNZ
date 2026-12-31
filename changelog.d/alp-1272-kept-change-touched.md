- **Sekreton's PostgreSQL check runs only the suites a change touches
  (ALP-1272).** The `kept-change-realdb` job ran its whole list for every change
  and could pass its 30-minute limit with no test failing. It now runs the listed
  suites that changed or import a changed file directly, and says how many are
  left. Pull request CI still runs every one. Contributor tooling only; nothing
  in the app changes.
