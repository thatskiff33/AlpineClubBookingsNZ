- **The member-money trial run now covers payments for a whole group (#4521).**
  `pnpm run member-money:back-post` takes an organiser's payment and every joiner
  it paid for as one item, prints each joiner's figures and saves nothing. If one
  joiner cannot be proved, the whole payment is left out and the list names them.
  A group paid, refunded and paid again is listed with both payments where the
  first is not in the journal. Still for a restored copy only, never the live
  site. No money moves.
