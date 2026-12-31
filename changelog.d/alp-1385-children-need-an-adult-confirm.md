- **A booking with a child's night and no adult is now stopped before it is
  confirmed or charged, not only when it is made or changed (ALP-1385).** Saved
  drafts and bookings on hold were not checked, so one made before the nightly rule
  could still be charged and confirmed with nobody looking at it.

  A member confirming or paying for a saved draft, or paying for a booking still on
  hold, sees which nights have no adult. They can edit the booking, or say why and send
  it to a Booking Officer. A hold that is due is not charged: it waits in
  **Approvals**, and officers get one email, on their **Booking review required**
  setting. It is not cancelled for this, but a waiting hold usually keeps no beds, so
  decide soon: if the lodge fills first it can lose its place. Once an officer approves
  it, they can press **Confirm pending guests now**, or leave it for the next run,
  which charges it if the lodge still has room. An officer pressing **Confirm pending guests now**, or confirming a draft for
  a member, sees the nights and gives a reason first; if those nights change before
  the reason arrives, they are shown again.

  A booking on hold whose last non-member was taken off could not be paid at all: its
  page kept asking for a card to save, and that failed. The page now takes the payment,
  after asking about any night with no adult.

  When an adult who was invited agrees to come, the nights they cover come off a
  waiting review, on both halves of a split booking, so a paid booking can check in.

  Bookings already paid or approved are not asked about again, and nothing changes at
  a lodge set to **Allowed, no adult needed**. An outside job that calls
  `POST /api/payments/charge-saved-method` with the cron secret can now get a 409 with
  the code `WAITS_FOR_OFFICER`: nothing was charged or changed, so record the booking
  as waiting and do not retry it as a failure.
