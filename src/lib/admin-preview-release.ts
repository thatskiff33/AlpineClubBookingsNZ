import { ADMIN_HUBS_LIVE } from "@/lib/admin-hubs/release";

/**
 * Whether the view-only role preview is switched on (C15 #4812). It ships
 * with admin hubs. Every preview surface reads the switch here, so the hub
 * registry gains one reviewed importer, not one per preview file.
 */
export const ADMIN_PREVIEW_LIVE = ADMIN_HUBS_LIVE;
