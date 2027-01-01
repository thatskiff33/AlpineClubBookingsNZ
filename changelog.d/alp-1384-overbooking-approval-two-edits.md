- **Two more booking edits treat an officer's overbooking approval correctly
  (ALP-1384).** When an officer knowingly lets a booking in over capacity, the app
  records that on the booking. Adding it to a work party, or removing it, wiped
  the record though no guest or night moved. The app could then read the overbooked
  lodge as one whose capacity had been cut, and cancel another party's approved,
  unpaid booking request. The record now stays. Adding a guest through the
  separate guest-add address, which no screen uses, did the opposite: it kept an
  old record on a booking that now fits, so an unpaid booking could still pay
  after its beds had gone to others. It now clears the record, as the Edit
  Booking page already did.
