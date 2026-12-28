- **Moving a booking now offers only the nights it frees (ALP-1256).**
  Someone waiting only for a night the booking kept could get the one offer
  if a spare bed was already available. Date changes and officer shifts now
  skip that entry. Extending a stay, or moving an unpaid booking that held no
  bed, sends no offer. When an officer changes a booking that has an open
  waitlist offer, the nights it gave up go to the next person in the queue.
