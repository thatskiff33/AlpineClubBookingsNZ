export interface XeroRecordReference {
  localModel: string
  localId: string
  label: string
  relation: string
  url: string | null
}

export interface XeroRecordBackLink {
  href: string
  label: string
}

interface XeroRecordActivitySummary {
  totalOperations: number
  failedOperations: number
  pendingOperations: number
  partialOperations: number
  activeLinks: number
}

export interface XeroRecordActivityOperation {
  id: string
  direction: string
  entityType: string
  operationType: string
  localModel: string | null
  localId: string | null
  localUrl: string | null
  localLabel: string | null
  status: string
  idempotencyKey: string | null
  correlationKey: string | null
  attemptCount: number
  replayable: boolean
  lastErrorCode: string | null
  lastErrorMessage: string | null
  requestPayload: unknown
  responsePayload: unknown
  xeroObjectType: string | null
  xeroObjectId: string | null
  xeroObjectNumber: string | null
  xeroObjectUrl: string | null
  createdByMemberId: string | null
  startedAt: string | null
  completedAt: string | null
  createdAt: string
  updatedAt: string
  supported: boolean
  reason: string | null
  /** #6010: a refund note a voided note holds back: it waits for an officer, not for a retry. */
  awaitsRefundNoteAnswer: boolean
  /** ALP-1179: stuck running, by the server's clock, as the operations list says it. */
  staleRunning: boolean
  manuallyResolvedAt: string | null
  /** ALP-1295: as the operations list says it. */
  mayBeInXero?: boolean
}

export interface XeroRecordObjectLink {
  id: string
  localModel: string
  localId: string
  localUrl: string | null
  localLabel: string | null
  xeroObjectType: string
  xeroObjectId: string
  xeroObjectNumber: string | null
  xeroObjectUrl: string | null
  role: string
  active: boolean
  metadata: unknown
  createdAt: string
  updatedAt: string
}

export interface XeroRecordInboundEvent {
  id: string
  source: string
  eventCategory: string | null
  eventType: string
  resourceId: string | null
  correlationKey: string
  status: string
  errorMessage: string | null
  processedAt: string | null
  createdAt: string
  payload: unknown
  xeroObjectUrl: string | null
  canReplay: boolean
}

export interface XeroRecordActivityData {
  rootRecord: XeroRecordReference
  scopeRecords: XeroRecordReference[]
  relatedRecords: XeroRecordReference[]
  summary: XeroRecordActivitySummary
  operations: XeroRecordActivityOperation[]
  links: XeroRecordObjectLink[]
  inboundEvents: XeroRecordInboundEvent[]
  backLink: XeroRecordBackLink | null
}
