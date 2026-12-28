file: src/lib/xero-membership-sync.ts
lines: 1688
reason: The flush already here takes the billing season keys before it chooses rows to delete. The lock and the read it protects have to sit together in that one transaction, and moving the flush to its own file would move a money path in the same change that fixes it.
