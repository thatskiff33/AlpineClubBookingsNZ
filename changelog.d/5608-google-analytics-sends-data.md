- **Google Analytics now receives page views (#5608).** With the analytics
  module on and a GA4 measurement ID saved, the Google tag loaded on public
  pages but never sent anything, so Google Analytics reported "No data
  received" however long the club waited. The app queued its commands in a
  form Google's tag ignores; it now uses the form Google documents. The rules
  for what may be sent are unchanged: the consent banner, the opt-out and the
  public-pages-only rule work as before. **Because data now reaches Google for
  the first time, check one Google-side setting before or straight after
  upgrading:** in Google Analytics, **Admin → Data streams → your web stream →
  Enhanced measurement**, switch **Page changes based on browser history
  events** off. Left on, Google records its own page views as visitors move
  around the app, including the sign-in and member pages the app never
  reports. See step 7 of
  [Set up Google Analytics](../docs/guides/integrations.md#set-up-google-analytics).
