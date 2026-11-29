- **Google Analytics now receives page views.** With the analytics module on
  and a GA4 measurement ID saved, the Google tag loaded on public pages but
  never sent anything, so Google Analytics reported "No data received" however
  long the club waited. The app queued its commands in a form Google's tag
  ignores; it now uses the form Google documents. What is sent, and when, is
  unchanged: the consent banner, the opt-out and the public-pages-only rule
  work as before.
