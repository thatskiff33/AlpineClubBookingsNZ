- **An authenticator-app code now works once (#5610).** A code from an
  authenticator app is good for about a minute and a half, to allow for a phone
  clock that is slightly out, and the same code could be accepted more than once
  in that time. Each code is now accepted once, at sign-in or when confirming it
  is you, as emailed codes and recovery codes already were.

  Members will rarely notice. Someone who signs in twice within the same
  half-minute is told the code did not match the second time, and enters the
  next code their app shows. The code used to set up an authenticator app also
  cannot then be used to sign in. Failed two-factor attempts made at the same
  moment are now each counted towards the lockout, and no authenticator, emailed or
  recovery code is accepted while the account is locked out. Nothing for club officers
  to change or do; see
  [the upgrade note](../docs/UPGRADING.md#an-authenticator-code-is-accepted-once-5610)
  for the deploy.
