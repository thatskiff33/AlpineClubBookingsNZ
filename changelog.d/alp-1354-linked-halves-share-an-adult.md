- **A non-member child booked with a member now gets an automatic bed (ALP-1354).**
  When members and non-members are booked together well ahead, the app stores them
  as two linked bookings. Automatic allocation looked for an adult in the child's
  own booking only, so the child was left without a bed on every night, and no
  screen said why.

  - The two linked bookings now count as one party. The child gets a bed on each
    night an adult from either booking is staying, normally in that adult's room
    when it has space.
  - An adult from any other booking still does not count, and neither does one
    from a cancelled linked booking or from a group trip's organiser.
  - Placing a child never takes the beds of the adults in their linked booking, and
    an arriving booking uses other free beds before it separates a child from them.
  - An adult whose booking holds its place can take a bed from their own unpaid
    linked booking, but only when no other bed can be found for them.
  - The bed board and the booking page now say when automatic allocation left a
    child without a bed because no adult is staying, and on which nights.
  - The board no longer warns about a child sharing a room with the adult from
    their linked booking.

  Children already waiting for a bed are placed the next time either booking is
  changed, or when an officer clicks **Run Auto Allocation**.

- **A child could be left sharing a room with an adult from another party, and now
  is not (ALP-1354).** When a booking that holds its beds needed a room with an unpaid booking's
  child in it, automatic allocation planned to move the child out first. If the new
  adult then took a bed that was already free, the child was not moved, and the two
  shared the room. It could happen to any booking not yet holding its beds, and to a
  child an officer had placed by hand. The child's booking is now moved to
  another room first. If no other room can take it, it goes back to the
  awaiting-allocation list.

  Rooms already shared this way are not changed. The bed board warns about each one:
  look for a child in a room with an adult from another booking.
