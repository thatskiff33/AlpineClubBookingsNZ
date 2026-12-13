- **The admin menu now counts it when the Alpine Central Server is on a different
  version ([triyder/AlpineClubBookingsNZ#136](https://github.com/triyder/AlpineClubBookingsNZ/issues/136)).** While this site is linked to
  the Alpine Central Server and the two are on different software versions,
  every sync with the server is paused. Until now only the setup page and the
  Daily digest said so. It is now counted in the admin menu's badges on Home
  and Club settings, with a matching card on the Admin Dashboard, which opens
  **Admin → Club settings → Alpine Central Server Setup**, where both version
  numbers are shown. It is shown only while the Alpine Central
  Server module is on, to admins who can open that page, and clears once a
  check finds the versions match. See
  [the dashboard guide](../docs/guides/dashboard.md#settings-reference).
