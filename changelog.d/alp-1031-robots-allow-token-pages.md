- **Search engines can now fetch the guest request pages and the QR-code
  maintenance page, so they see these pages' "do not index" instruction.**
  `robots.txt` disallowed `/book` and `/lodge`, and because its rules match by
  prefix, that also blocked every `/booking-requests/...` and
  `/lodge-maintenance/...` address. A crawler that found a shared link never
  fetched the page, never saw its `noindex`, and could still list the bare
  address. `robots.txt` now allows both paths explicitly; everything it
  disallowed before stays disallowed. Nothing to do after upgrading.
