- **Unlinking a dependant no longer fails when another officer is changing the
  same family.** When one officer unlinked a dependant while another edited or
  deleted the family, approved a removal from it, or approved the archive,
  cancellation or account deletion of the parent or the dependant, the database
  could stop one of the two saves with an error. Both now save. The same is
  fixed for linking a dependant, or approving a child request, with the
  dependant's own email address chosen. An unlink that leaves the dependant with
  their other parent now also waits if that parent is being cancelled, archived
  or deleted at that moment, and then works from what was saved: it no longer
  sends the dependant's email to someone who has just left. If the unlink is
  first, the other officer can be asked to try again. Nothing to do after
  upgrading.
