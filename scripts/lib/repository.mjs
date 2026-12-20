/**
 * This repository, as GitHub names it (`owner/repo`). The one home of the slug
 * (INV-SSOT-001): scripts that call the GitHub API by default, and the agent
 * hook that keeps this repository merge-commit-only, read it from here.
 * `package.json`'s `repository.url` must name the same repository; the agent
 * hook suite pins the two together. No imports, so a bare `node` hook can load it.
 */
export const REPOSITORY_SLUG = "thatskiff33/AlpineClubBookingsNZ";
