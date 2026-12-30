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
  - The bed board and the booking page now say when automatic allocation left a
    child without a bed because no adult is staying, and on which nights.
  - The board no longer warns about a child sharing a room with the adult from
    their linked booking.

  Children already waiting for a bed are placed the next time either booking is
  changed, or when an officer clicks **Run Auto Allocation**.
