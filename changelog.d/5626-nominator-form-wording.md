- **The membership application form no longer shows an applicant another
  member's name or why they cannot nominate (#5612).** When a nominator email
  could not be used, the form used to say either that the address was not an
  active, paid-up member, or, for a member not yet eligible to nominate, that
  member's full name and the reasons (their induction, how long they had been
  a member, or how many nights they had stayed).

  Now every nominator email that cannot be used gets the same sentence, naming
  only the email the applicant typed: "[email] cannot be used as a nominator.
  Check the address, or choose another current [club name] member." If both
  emails cannot be used, both are reported, each under its own field.

  Officers replacing a nominator on the Member Applications page are still told
  the member's name and the reason. An applicant can still learn whether an
  email can be used as a nominator; the form's existing limit of 3 submissions
  an hour from one IP address applies, and this is recorded as an accepted risk in
  the [security attack-surface notes](../docs/SECURITY-ATTACK-SURFACE.md).
