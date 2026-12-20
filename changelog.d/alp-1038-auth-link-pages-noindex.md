- **The password reset, email verification, email change and old `/register`
  pages now tell search engines not to list them.** None of them said
  `noindex`, and `robots.txt` hid all four from crawlers, so an emailed link
  that somebody posted in public could still be listed as a bare address.
  `robots.txt` now lets a crawler fetch `/reset-password` and `/register`, so
  it sees that instruction; loading either changes nothing (the reset form
  uses its link only when submitted, and `/register` only redirects to the
  application form). `/verify-email` and `/confirm-email-change` stay hidden
  from crawlers, because opening either one uses the emailed link straight
  away. Nothing to do after upgrading.
