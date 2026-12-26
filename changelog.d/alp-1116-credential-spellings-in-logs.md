- **Logs and error reports hide sign-in details in more of the ways they are
  spelled.** That covers a value in quotes after "Bearer", every credential name
  that is already hidden in structured data, in more kinds of quotes, a value with a
  bracket or an escaped quote in it, and a value with unusual characters after a
  credential's name. Ordinary sentences and what a provider said went wrong stay
  readable. Lines saved before the upgrade are not changed.
