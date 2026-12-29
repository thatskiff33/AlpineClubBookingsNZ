- **Confirming subscription billing now checks each family for a new invoice
  again just before charging it (ALP-1303).** The billing preview leaves a
  family out when any of its members already has an invoice that covers the
  family. If a paid-status check recorded such an invoice while an officer was
  confirming the run, and it was on a relative the new charge does not cover,
  the family was still charged. The run now looks at the family again just
  before writing its charge. If anyone in it now has an invoice that covers the
  family, or an officer has just marked the family as already invoiced, nobody
  is billed and the page asks for a fresh preview, which leaves that family
  out. Where the family's earlier charge was closed as already paid, a payment
  just recorded or reversed for a member it covered also asks for a fresh
  preview, which bills the family, leaves it out or warns you, as it always
  has. An invoice, mark or payment saved after that last look, but before the
  run finishes, is still not seen, the same as one saved just after the run.
  Nothing to do after upgrading.
