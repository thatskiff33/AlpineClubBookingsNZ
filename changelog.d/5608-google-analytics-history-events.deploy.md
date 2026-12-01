## Who

officer

## What to do

Before or during the deploy, if the club has Google Analytics switched on, switch off the GA property's "Page changes based on browser history events" setting.

In Google Analytics, open **Admin → Data streams → your web stream → Enhanced measurement** and turn **Page changes based on browser history events** off. This release is the first in which page views actually reach Google, and with that setting on Google records its own page views on in-app navigation, including excluded pages such as `/login` and `/dashboard`. The application cannot stop it. The full reasoning is in `docs/guides/integrations.md`, "Set up Google Analytics", step 7.

## How to check it worked

The web stream's Enhanced measurement panel shows "Page changes based on browser history events" switched off.
