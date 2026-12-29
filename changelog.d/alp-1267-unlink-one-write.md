- **Unlinking a dependant no longer fails when another officer is changing the
  same family.** When one officer unlinked a dependant while another edited or
  deleted the family, approved a removal from it, or approved the parent's
  archive, cancellation or account deletion or the dependant's archive, the
  database could stop one of the two saves with an error. Both now save. The same is
  fixed for linking a dependant, or approving a child request, with the
  dependant's own email address chosen. An unlink that leaves the dependant with
  their other parent now also waits if that parent's cancellation, archive or
  account deletion is already being saved, and then works from what was saved:
  it no longer sends the dependant's email to someone who has just left. Up to
  that point the other officer can be asked to try again instead. When two
  officers unlink a dependant from both parents at once, neither parent is put
  back. An unlink that cannot finish because of another save now says so and
  asks the officer to try again. Nothing to do after upgrading.
