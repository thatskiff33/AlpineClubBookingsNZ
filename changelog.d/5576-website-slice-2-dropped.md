- **The home page, Join, Contact and the membership application form stay built
  on every visit (#5264).** The v0.14.0 notes said these four pages would follow
  the club's other pages into being stored and reused "once this one has been
  measured on a real deployment". That step is withdrawn: production is fast
  enough, the home page already keeps a one-minute copy for signed-out visitors
  (#2322), and the other three carry forms and per-visitor details that a stored
  copy could get wrong.

  Nothing changes on your site. The four pages behave exactly as they do today.
