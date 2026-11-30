- **A slow email re-send no longer marks an email sent while an officer's Try
  again is still sending it (#5569).** Rarely, a re-send by the half-hourly
  email retry job could take longer than half an hour, and the email was then
  flagged on the Exhausted Email Failures queue. If an officer pressed Try
  again and the slow re-send finished during the new attempt, the record was
  marked sent while that attempt was still under way. If the new attempt then
  failed, the email was not put back for another try and officers were not
  told.

  The retry job now changes an email's record only while the record is still
  as the job itself left it. A re-send that finishes late leaves the record to
  the queue and the officer's Try again, and the job's log notes the late copy.
  The records it marks blocked, withheld or set aside before sending are
  protected the same way. As before, Try again on a flagged email can mean the member gets
  it twice, which the queue already warns about.
