- **Audit log entries keep whole ids.** An id in an audit entry could lose
  its last part, shown as a redacted card number, when those digits happened
  to look like a valid card number. Ids are now kept whole; real card numbers
  are still hidden. Nothing to do after upgrading.
