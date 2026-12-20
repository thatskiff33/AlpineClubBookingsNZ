- **Admin alerts can use a prepared message even when the optional message
  builder is explicitly unset (#5635).** The alert now sends the supplied
  subject and body instead of stopping before delivery. Recipient preferences
  and delivery rules are unchanged.
