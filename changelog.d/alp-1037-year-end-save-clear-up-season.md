- **Changing the financial year-end month now clears stale "Not required"
  subscription records in the right season.** When a club that has chosen its
  subscription liability rule saved a new year-end month, the clean-up of
  stale "Not required" records ran against the season under the old month, so
  the current season under the new month kept those records until the next
  save. The save now uses the month it leaves in effect and reports how many
  records it reset. The liability rule preview is unchanged: it still uses the
  stored month. Save year-end and rule changes separately, and preview the
  rule before saving it. Nothing to do after upgrading.
