import { ADMIN_LIST_DEFAULT_PAGE_SIZE } from "@/lib/admin-list-page"

/**
 * The query string of a filtered Xero list read (operations, inbound events):
 * the panel's filters, its page, and the created-date range when set. The
 * panels also hand it to `useAutoLoadOncePerOpening` as the `queryKey`, so a
 * change to any of these reloads the list once (#5723).
 */
export function xeroListQuery(
  filters: Record<string, string>,
  page: number,
  createdFrom: string,
  createdTo: string,
): string {
  const params = new URLSearchParams({ ...filters, page: String(page), pageSize: String(ADMIN_LIST_DEFAULT_PAGE_SIZE) })
  if (createdFrom) params.set("createdFrom", createdFrom)
  if (createdTo) params.set("createdTo", createdTo)
  return params.toString()
}
