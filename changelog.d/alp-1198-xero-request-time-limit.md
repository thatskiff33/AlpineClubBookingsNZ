- **A stalled Xero request now ends after 60 seconds.** Requests to Xero had no
  time limit, so one that stalled could hang without end. Each is now ended at 60
  seconds, and an extra invoice's at 30 as before. There is no new setting.
- **The app no longer repeats a document Xero never answered for by itself.** An
  invoice, credit note or credit allocation cut off this way may already be in
  Xero. The failed operation says so, and the app sends no other copy until an
  officer checks Xero, then retries that operation or resolves it. Meanwhile the
  same payment's other refund credit notes wait, a group's replacement invoice
  waits for the one before it, **Retry all** leaves the
  operation out, and the nightly check raises no replacement refund credit note.
- **Officers are emailed the first time Xero never answers for a money
  document**, once for each document, and the operation says what to do whether or not
  the document is there.
- **Resolving a credit note behind a member's credit now asks for its number**,
  so the credit can be spent and no second note is made for it. A row resolved
  earlier can still be given one.
- **A credit already applied to an invoice in Xero is not applied twice.** When
  Xero never answered, a retry reads the credit note first and records what is
  there.
- **Resolving a booking invoice Xero never answered for now asks for its
  number.** The app checks the invoice in Xero, links it to the booking and picks
  up any payment already on it, so a paid booking is not released as unpaid. For
  a booking change's extra invoice, the officer gives its number or says the
  change was billed another way.
- **An invoice that names another booking, an entrance fee or a subscription is
  refused** when an officer gives its number. The app reads the reference on the
  invoice in Xero, so one member's two invoices for the same amount cannot be
  mixed up. An invoice with no reference,
  or with a person's own words, is still taken.
- **Finance is told when a found invoice needs a look.** A task in Xero
  operations appears where the booking was cancelled before the invoice was
  found, and says how much of a card payment the club kept, so that invoice is
  not voided. Another appears where the invoice already held money that is not
  the booking's card payment, because the member may have paid twice.
- **Two officers can no longer give the same invoice for two different things at
  the same moment.** The first is recorded and the second is refused.
- **An entrance fee or subscription invoice Xero never answered for cannot be
  resolved.** Retry looks in Xero first, links the invoice it finds, paid or not,
  and makes nothing twice.
- **A credit note already refunded or partly used elsewhere is refused** when an
  officer gives its number for a member's credit.
- **A group's combined invoice Xero never answered for cannot be resolved.** It
  is voided in Xero if it is there, and retried, so two invoices are never both
  asked for.
- **A payment on an invoice that Xero never answered for** is no longer shown as
  simply not recorded. The booking page and the failed operation ask an officer
  to look for it on the invoice in Xero before retrying.
- **The daily card payment check no longer records a second payment in Xero**
  after one Xero never answered for. It asks an officer to look instead.
