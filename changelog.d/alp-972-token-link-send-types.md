- **A one-time email link can only be placed in the template data of the
  emails that carry one (#5635).** Password-reset, sign-in, pay and similar
  links are refused at compile time if they are put in `templateData` for any
  other email. Members and officers see no change in what is sent.
