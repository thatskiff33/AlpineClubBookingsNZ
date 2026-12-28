- **Moving a booking now offers only the nights it frees (ALP-1256).**
  Someone waiting only for a night the booking kept could get the one offer
  if a spare bed was already available. Date changes and officer shifts now
  skip that entry. Extending a stay, or moving an unpaid booking that held no
  bed, sends no offer. An officer date shift of a booking with an open waitlist
  offer still looks for the next person, now only for the nights given up.
  Moving an entry that is still waiting does not send it an offer.
