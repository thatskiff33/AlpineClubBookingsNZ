- **Linking a dependant to a second parent no longer fails when another officer
  is removing the first.** When one officer linked a dependant to a second parent
  without choosing whose email they get, and the first parent could no longer be
  their email contact, the database could stop one of two saves made at the same
  moment: that link, or the first parent's archive, cancellation or account
  deletion, or an edit or delete of the family. Both now save, with the same
  result and the same audit entries as before. Nothing to do after upgrading.
