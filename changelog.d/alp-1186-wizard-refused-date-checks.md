- **The member booking page stays on the dates when they could not be checked
  (ALP-1186).** After a member picks dates, the page asks two questions before it
  opens **Add Guests**: which beds are free, and whether the booking rules allow
  the stay. If either was answered with an error, the page moved on and said
  nothing, so a member could fill in the whole party before being refused at the
  end. Now it stays on the dates, says which check could not be made, and lets
  the member choose the dates again, as it already did for a dropped connection.
  A refusal that gives a reason, such as an account that needs its second sign-in
  step, shows that reason. Dates that do not meet a rule are handled as before.
  Nothing to do after upgrading.
- **Choosing the same dates again no longer clears each guest's own dates
  (ALP-1234).** When a member came back to a booking kept in the browser tab and
  the check of its dates failed, the way on was to choose the same dates again,
  and that cleared the separate dates set for each guest and the tick to use
  account credit, with nothing said. Both now stay. Choosing different dates
  still clears them. Dates a member chooses while the kept booking's own dates
  are waiting to be checked are also no longer replaced by the kept ones.
