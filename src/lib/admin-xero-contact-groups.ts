import { ApiRefusalError, isModuleGatedNotFound } from "@/lib/api-error-message";
import { unconfirmedServerWriteMessage, unverifiedWriteMessage } from "@/lib/unverified-write-copy";
import {
  XERO_CONTACT_GROUPS_VIEW_FORBIDDEN,
  XeroModuleOffError,
  xeroReadRefusal,
} from "@/hooks/xero-read-refusal";

const CONTACT_GROUPS_FALLBACK = "Failed to load Xero contact groups";

// `?refresh=1` saves what Xero sends, so a lost or unworded answer to it is not
// a failed load: the refresh may have finished (#5347).
const GROUPS_REFRESHED = "the Xero contact groups were refreshed";
const CHECK_GROUPS = "Reload the page to see the groups as they are now, then refresh again if you need to.";
const REFRESH_UNREAD = unverifiedWriteMessage(GROUPS_REFRESHED, CHECK_GROUPS);
const REFRESH_UNCONFIRMED = unconfirmedServerWriteMessage(GROUPS_REFRESHED, CHECK_GROUPS);

interface AdminXeroContactGroup {
  id: string;
  name: string;
  contactCount: number;
}

interface ContactGroupsResponsePayload {
  groups?: AdminXeroContactGroup[];
  error?: string;
  refreshed?: boolean;
  lastRefreshedAt?: string | null;
}

type ContactGroupsFetchResponse = {
  ok: boolean;
  status: number;
  json(): Promise<ContactGroupsResponsePayload | null>;
};

export type ContactGroupsFetch = (
  input: string,
  init?: RequestInit
) => Promise<ContactGroupsFetchResponse>;

export interface LoadAdminXeroContactGroupsResult {
  groups: AdminXeroContactGroup[];
  refreshed: boolean;
  lastRefreshedAt: string | null;
}

interface LoadAdminXeroContactGroupsOptions {
  refreshFromXero?: boolean;
  fallbackToRefreshIfEmpty?: boolean;
  repairMissingContactCache?: boolean;
  fetchImpl?: ContactGroupsFetch;
}

async function requestContactGroups(
  fetchImpl: ContactGroupsFetch,
  refreshFromXero: boolean,
  repairMissingContactCache: boolean
): Promise<LoadAdminXeroContactGroupsResult> {
  const params = new URLSearchParams();
  if (refreshFromXero) {
    params.set("refresh", "1");
  }
  if (refreshFromXero && repairMissingContactCache) {
    params.set("repairMissingContactCache", "1");
  }
  const query = params.toString();
  const suffix = query ? `?${query}` : "";
  const noAnswer = refreshFromXero ? REFRESH_UNREAD : CONTACT_GROUPS_FALLBACK;
  // A dropped connection rejects with the browser's own words ("Failed to
  // fetch"), which the callers show as they find them (#5347).
  const response = await fetchImpl(`/api/admin/xero/contact-groups${suffix}`).catch(() => {
    throw new ApiRefusalError(noAnswer);
  });
  const payload = await response.json().catch(() => null);

  if (!response.ok) {
    // This route has no 404 of its own, so one in the gate's shape is the gate's.
    if (isModuleGatedNotFound(response.status, payload)) throw new XeroModuleOffError(CONTACT_GROUPS_FALLBACK);
    throw xeroReadRefusal(
      response.status,
      payload,
      refreshFromXero && response.status >= 500 ? REFRESH_UNCONFIRMED : CONTACT_GROUPS_FALLBACK,
      XERO_CONTACT_GROUPS_VIEW_FORBIDDEN,
    );
  }

  // A good status with a page that is not JSON is no answer: it must not read
  // as "Xero has no contact groups".
  if (!payload) throw new ApiRefusalError(noAnswer);

  return {
    groups: Array.isArray(payload?.groups) ? payload.groups : [],
    refreshed: payload?.refreshed === true,
    lastRefreshedAt:
      typeof payload?.lastRefreshedAt === "string"
        ? payload.lastRefreshedAt
        : null,
  };
}

export async function loadAdminXeroContactGroups(
  options: LoadAdminXeroContactGroupsOptions = {}
): Promise<LoadAdminXeroContactGroupsResult> {
  const fetchImpl = options.fetchImpl ?? (fetch as ContactGroupsFetch);
  const refreshFromXero = options.refreshFromXero === true;
  const repairMissingContactCache = options.repairMissingContactCache === true;
  const initial = await requestContactGroups(
    fetchImpl,
    refreshFromXero,
    repairMissingContactCache
  );

  if (
    !refreshFromXero &&
    options.fallbackToRefreshIfEmpty &&
    initial.groups.length === 0
  ) {
    return requestContactGroups(fetchImpl, true, repairMissingContactCache);
  }

  return initial;
}
