- **Only the club's live site reads the bounce mailbox (ALP-1181).** A test
  site restored from the live database, with the live encryption key, used to
  open the club's live mailbox and mark its bounce reports as read. Now a copy
  leaves the mailbox alone, and so does a site that has not been declared as
  the live one. The Bounce mailbox card on the Email Deliverability page says
  when this site is not reading the mailbox, why, and what to do. If your live
  site has never been declared as live, bounces stop being read until it is:
  see [Environment Safety](../docs/guides/environment-role.md#declare-a-live-site).
