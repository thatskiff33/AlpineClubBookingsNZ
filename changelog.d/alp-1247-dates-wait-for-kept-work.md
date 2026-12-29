- **Coming back to the member booking page no longer swaps the dates you just
  picked for older ones (ALP-1247).** The page keeps an unfinished booking in the
  browser tab and brings it back once it knows who is signed in. On a slow
  connection the calendar could open first, and dates picked in that moment were
  replaced by the kept lodge, dates and guests. Now the calendar waits until the
  kept booking is back. If the sign-in check fails, or takes longer than eight
  seconds, the calendar opens anyway and the page says the kept booking could not
  be brought back, with a **Try again** button; it is not lost unless new dates
  are chosen in its place. A visit with nothing kept in the tab does not wait.
  Nothing to do after upgrading.
