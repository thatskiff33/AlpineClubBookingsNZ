- **The member-money trial run now covers account credit (#4521).**
  `pnpm run member-money:back-post` takes a member's whole credit history with
  every booking it was spent on or came back from, oldest first, and saves
  nothing. Each member gets a line: the credit left, and the app's own balance
  beside it. A credit row that cannot be proved is listed with its reason, the
  booking it is on, and every later row that needs it. Nothing is guessed.
  `--member <id>` tries one member. Still for a restored copy only, never the
  live site. No money moves.
