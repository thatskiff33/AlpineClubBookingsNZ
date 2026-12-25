- **Approving a school booking no longer answers "failed" after it was saved,
  and the request to invoice the school is no longer lost.** With the Xero
  module off, the site emails the admins to invoice the school by hand. If it
  could not read the contact who owned the booking at that moment, the officer
  was told the approval had failed, the email was never sent and the approval
  was missing from the audit log. Approving again did not send it. The approval
  is now reported as saved, the email goes out with the school's name and the
  request's own contact address, and the audit log records it. Nothing to do
  after upgrading.
