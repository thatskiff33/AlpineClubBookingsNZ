import type { SkippedOperation } from "./types"

/** The operations Retry Active Failed left unqueued, each by the full id its reason may name. */
export function SkippedOperations({ operations }: { operations: SkippedOperation[] }) {
  if (operations.length === 0) return null
  return (
    <div className="mt-2 text-xs">
      <p className="font-medium">Not queued:</p>
      <ul className="mt-1 space-y-1">
        {operations.map(({ id, reason }) => (
          <li key={id}>
            <span className="select-text break-all font-medium">{id}</span>: {reason}
          </li>
        ))}
      </ul>
    </div>
  )
}
