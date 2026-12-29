- **Two people causing the same settings row to be added at the same moment no
  longer get an error (ALP-1299).** The app adds some rows the first time they
  are needed: the Xero message status, the club settings a setup import fills
  in, the default finance report categories, and the settings the yearly dietary
  clean-up reads. If two requests did that at once, the second could fail. A
  school booking approval could fail the same way if a member merge finished at
  the same moment. All of these now succeed. If an admin saves a setting during a
  setup import, the import's file still decides the settings it lists, and the
  admin's other settings are kept.
- **A member merge that is overtaken by a change now says so (ALP-1299).** If the
  member being kept gained a matching record while the merge was running, such as
  opening a notice or their joining-fee invoice being finished in Xero, the merge
  stopped with an unexplained error. Nothing was saved. It still stops and saves
  nothing, but now asks you to run the preview again and then retry. Nothing to do
  after upgrading.
