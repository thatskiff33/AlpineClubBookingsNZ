- **The booking desk no longer moves on when the check for free beds fails
  (ALP-1184).** On **Book on Behalf**, if the site answered that check with an
  error, the page opened the guests step anyway and said nothing. Its warning
  about beds running short, and the block on **Save as Draft**, then went by the
  dates looked at before, or by the club's overall number of beds if none had
  been checked. No booking could go over capacity without being asked about,
  because the server checks again on **Confirm Booking**. The page now says the
  free beds could not be checked and stays on the dates, as it already did for a
  dropped connection. For an officer whose own membership limits them
  to certain lodges, that check was always refused at the others; it is now
  answered there too. The calendar still shows **?** for those lodges' nights,
  and the nights can be chosen. Nothing to do after upgrading.
