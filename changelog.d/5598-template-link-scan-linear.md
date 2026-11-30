- **Saving a long email template no longer slows the server (#5598).**
  The **Email Messages** check for unsafe links read a long run of letters
  once from every letter, and trimmed a long run of full stops or semicolons
  inside a link once from every one, so its time grew with the square of the
  body's length. It now reads each run once. It refuses exactly the same links
  as before.
