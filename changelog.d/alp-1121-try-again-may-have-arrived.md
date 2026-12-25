- **A failed Try again no longer hides that the first copy of an email may have
  arrived (ALP-1121).** If the app stops while it is sending an email, the
  Email Deliverability page marks it **May already have been delivered**. Until
  now, pressing **Try again** on one and having that copy fail removed the mark,
  and officers were told only that the email "has failed after 3 attempts and
  will not be retried". Now the mark stays, and officers get the *Email delivery
  not confirmed* alert again. The page still shows why the new copy failed.
  Nothing is sent more often than before.
