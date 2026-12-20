- **Records are now put in order by their ids the same way on every server
  (#5691).** About sixty places that sorted by a record's id or key used the
  server's language rules; they now use the one code-unit order the app already
  uses for identities. Ids the app creates order the same either way, so lists,
  reports, bed moves and Xero repairs are unchanged. A configuration export
  whose club-chosen keys differ only in capital letters or punctuation may list
  those rows in a different order, so its checksum can differ from an earlier
  export of the same settings; every value is unchanged and an earlier export
  still imports.
