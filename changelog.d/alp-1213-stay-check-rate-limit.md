- **The check for free beds on a stay now has a rate limit (ALP-1213).** Choosing
  dates to book asks the site how many beds are free on each night. That question
  had no limit on how often it could be asked, although the calendar's month view
  did. It now takes up to 60 a minute from one internet connection, counted apart
  from the calendar and prices, so it does not use up the allowance that several
  people booking from one office or lodge already share
  for those. An AI app gets its own 60 for each connection.

  Someone who goes over the limit, on the member booking page or **Book on
  Behalf**, stays on the dates and is told to wait a minute and choose them
  again. Before this, the member page would have moved on to the guests with no
  warning about beds. Nothing to do after upgrading.
