- **Opening or acknowledging a notice twice at the same moment no longer fails
  (ALP-1265).** If a member double-clicked "Acknowledge", or opened a new notice
  in two tabs at once, the second request could fail with an error. The first
  one had been saved, so nothing was lost. If a member acknowledged a new notice
  while the app was still recording that they had opened it, the acknowledgement
  could fail with an error, and it was not saved until they pressed the button
  again. All of these now succeed. The first time the notice was opened and the
  first time it was acknowledged are kept. The same goes for an AI app marking a
  notice as read. Nothing to do after upgrading.
