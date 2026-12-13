## Who

operator

## What to do

After deploying, tell officers that the admin area now opens on the hub menu and that nothing needs updating: bookmarks and links in emails already sent keep working through temporary (307) redirects to each page's hub address, and new links the app writes open the hub address directly. Do not edit bookmarks or email templates in bulk. The menu and each hub's landing show only what an officer's role may open, in place of the old sidebar groups, and a Full Admin's role preview is view-only. There is no data migration.

If the hub menu has to be taken back, set `ADMIN_HUBS_LIVE` to `false` in `src/lib/admin-hubs/release.ts`, rebuild and redeploy. That restores the old sidebar and the old addresses, with each hub address redirecting back to its old one. The rollback pull request also flips the tests that pin the switch on (`release.ts` lists them) and regenerates the admin email pins with `UPDATE_EMAIL_RENDER_PINS=1`, because those emails link to the old addresses again. Written directions in the app then name a page without its hub, for example "Admin → Club Currency & Locale". The four retired redirect-only pages (Fee Configuration, Booking Approvals, Booking Change Requests and Display Settings) stay deleted either way: their addresses still redirect in one step to the page each was merged into, on the right tab.

## How to check it worked

Signed in as a Full Admin, an old bookmark such as `/admin/bookings` or `/admin/booking-approvals` opens the matching hub page (`/admin/booking-desk/bookings`, or Booking Requests on its Approvals tab) with the query kept. Signed in as an officer with a restricted role, the menu lists only that role's hubs and pages, and every link in it opens.
