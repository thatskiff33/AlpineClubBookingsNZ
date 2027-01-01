- **Changing a booking's dates with "Multiple date ranges" on now changes the
  booking's dates (ALP-1311).** The booking editor kept sending each guest's old
  nights, so new dates typed into **Check-in** or **Check-out** were dropped
  without a word, and the booking kept, priced and held beds on nights the person
  had taken out. Now each guest's nights follow the dates: nights outside them go,
  a gap inside them is kept, and a guest who was staying every night stays every
  new night. If a new first or last night would be left with nobody, the guests
  who arrived first or left last cover it. The night grid shows the result, and
  the price is worked out on it, before anything is saved. Clearing a date box
  with **Multiple date ranges** on no longer breaks the page; nothing is priced or
  can be saved until both dates are filled in. Nothing to do after upgrading.
