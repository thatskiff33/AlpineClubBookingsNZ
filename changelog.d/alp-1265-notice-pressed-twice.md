- **Opening or acknowledging a notice twice at the same moment no longer fails
  (ALP-1265).** If a member double-clicked "Acknowledge", or opened a new notice
  in two tabs at once, the second request could fail with an error. The first
  one had been saved, so nothing was lost. Both now succeed, and the first time
  the notice was opened and the first time it was acknowledged are kept. The same
  goes for an AI app marking a notice as read. Nothing to do after upgrading.
