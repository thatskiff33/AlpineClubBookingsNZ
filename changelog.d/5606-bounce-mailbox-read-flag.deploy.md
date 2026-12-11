## Who

operator

## What to do

After the deploy, for a club that names a bounce mailbox under Admin → Help & system →
Email Deliverability, check that the mailbox's user may mark messages in the
bounce folder as read. The site sets the read flag (`\Seen`, the IMAP `STORE`
command) on each bounce report it has handled, and changes nothing else in the
mailbox.

An ordinary mailbox account can already do this. A shared or delegated
mailbox, or a server that uses access control lists, may need the right added
for that user (the `s` right, with `w` on some servers). A club that names no
bounce mailbox has nothing to do.

## How to check it worked

A bounce report that was unread in the mailbox shows as read after the next
check, which runs at 10 and 40 minutes past each hour. If reports stay unread
while the card says the mailbox was read, the server is refusing the flag:
bounces are still being handled, and the application log has a `bounce-mailbox`
warning that says how many reports could not be marked.
