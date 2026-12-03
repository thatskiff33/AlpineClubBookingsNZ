- **The secret scan on a pull request now reads only that pull request's own
  commits (#5673).** It used to re-read the whole history of `main` on every
  pull request, which took most of the check's seven or so minutes and could
  find nothing the pull request had caused. That history is still scanned in
  full on every push to `main`, and every branch is still swept weekly.

  Every commit a pull request adds is still scanned, including a secret that
  was added and then removed, and one written while resolving a merge
  conflict. If the range of commits cannot be worked out, the check fails or
  scans the whole history instead; it never passes having scanned nothing.
  The check keeps its name, `Secret scan (gitleaks)`, and nothing changes for
  clubs or operators.
