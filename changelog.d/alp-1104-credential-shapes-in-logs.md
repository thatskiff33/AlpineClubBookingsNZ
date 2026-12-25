- **Logs and error reports hide sign-in details in more of the forms they are
  written in.** That covers a sign-in code at the start of a web address's query
  when Sentry records the query on its own, a user name and password sent with
  Basic authorisation, and structured data given as a password or token. Ordinary
  sentences, such as one about a Basic membership, stay readable. Lines saved
  before the upgrade are not changed.
