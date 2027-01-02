import type { PRIVACY_RETENTION_CLASSIFICATION } from "@/lib/privacy-retention-classification";

/**
 * Where each personal model goes in a subject access export (#4915,
 * `INV-PRIV-025`).
 *
 * The keys are exactly the models `PRIVACY_RETENTION_CLASSIFICATION` marks
 * `personal`: the `satisfies` below makes a new personal model a type error
 * until it is placed, and `subject-access-export-census.test.ts` holds the same
 * to the classification at run time. A value is either the export section that
 * carries the subject's rows, `additionalRecords.<Model>` for a model with its
 * own subject-filtered list, or `{ excluded }` with the reason the file gives.
 */
type Classification = typeof PRIVACY_RETENTION_CLASSIFICATION;
export type PersonalModel = {
  [K in keyof Classification]: Classification[K] extends "personal" ? K : never;
}[keyof Classification];

/** The top-level sections of the export that carry a subject's rows. */
export const SUBJECT_ACCESS_SECTIONS = [
  "profile",
  "accessRoles",
  "applications",
  "subscriptions",
  "cancellationRequests",
  "bookings",
  "guestAppearances",
  "bookingRequests",
  "choreAssignments",
  "auditLog",
  "photos",
  "posts",
  "changeRequests",
  "emailLog",
  "emailSuppressions",
  "issueReports",
  "hutLeaderAssignments",
  "familyGroups",
  "partnerLinks",
  "notificationPreferences",
  "credits",
  "refundRequests",
  "inductions",
  "maintenanceReports",
  "moneyLines",
] as const;
export type SubjectAccessSection = (typeof SUBJECT_ACCESS_SECTIONS)[number];

type Placement =
  | SubjectAccessSection
  | `additionalRecords.${PersonalModel}`
  | { readonly excluded: string };

const SECRET = { excluded: "Security secret: its existence is disclosed on request to the privacy officer, never its value." };
const SHARED = { excluded: "Shared with other people and has no subject-only filter: the privacy officer reviews it and separates other people's information." };
const CLUB_CONFIG = { excluded: "Club settings or content: any officer attribution or personal text in it is supplied by the privacy officer on request." };
const OPERATIONAL = { excluded: "Operational or provider record that can mix several people or security identifiers: the privacy officer reviews it on request." };

export const SUBJECT_ACCESS_EXPORT_COVERAGE = {
  Member: "profile",
  MemberAccessRole: "accessRoles",
  PasswordResetToken: SECRET,
  MagicLinkToken: SECRET,
  EmailVerificationToken: SECRET,
  EmailChangeToken: SECRET,
  TwoFactorEmailCode: SECRET,
  TwoFactorRecoveryCode: SECRET,
  TwoFactorSessionChallenge: SECRET,
  SessionReauthChallenge: SECRET,
  WebAuthnCredential: SECRET,
  WebAuthnChallenge: SECRET,
  WebAuthnSignInTicket: SECRET,
  MemberApplication: "applications",
  NominationToken: SECRET,
  PartnerInviteToken: SECRET,
  MemberSubscription: "subscriptions",
  MembershipSubscriptionCharge: SHARED,
  MemberJoiningFeeCharge: "additionalRecords.MemberJoiningFeeCharge",
  MembershipSubscriptionChargeComponent: SHARED,
  MembershipSubscriptionChargeCoverage: "additionalRecords.MembershipSubscriptionChargeCoverage",
  MemberSubscriptionAgeUpAdjustment: "additionalRecords.MemberSubscriptionAgeUpAdjustment",
  FamilyGroupSeasonInvoiceMarker: SHARED,
  MembershipBillingException: "additionalRecords.MembershipBillingException",
  MembershipSubscriptionBillingSettings: CLUB_CONFIG,
  XeroGroupingSettings: CLUB_CONFIG,
  XeroMemberGroupingDryRun: OPERATIONAL,
  SeasonalMembershipAssignment: "additionalRecords.SeasonalMembershipAssignment",
  MembershipCancellationRequest: "cancellationRequests",
  MembershipCancellationRequestParticipant: "cancellationRequests",
  MemberLifecycleActionRequest: "additionalRecords.MemberLifecycleActionRequest",
  Booking: "bookings",
  BookingEvent: SHARED,
  BookingGuest: "guestAppearances",
  BookingGuestNight: "guestAppearances",
  BookingGuestNightAdjustment: SHARED,
  GroupBooking: SHARED,
  GroupBookingJoin: SHARED,
  GroupBookingSettlement: SHARED,
  // #5005: a paid-booking import. The imported booking and its payment are in
  // `bookings`; the batch spans every booking in a file, and a row is one
  // booking's whole party with no subject-only filter.
  BookingImportBatch: OPERATIONAL,
  BookingImportRow: SHARED,
  BookingRequest: "bookingRequests",
  BookingRequestPendingAdultReservationNight: SHARED,
  BookingRequestQuote: SHARED,
  PaymentLink: SHARED,
  BookingRequestSettings: CLUB_CONFIG,
  MemberGuestSettings: CLUB_CONFIG,
  Locker: SHARED,
  BedAllocation: SHARED,
  BedAllocationSettings: CLUB_CONFIG,
  MemberFieldsSettings: CLUB_CONFIG,
  Payment: "bookings",
  ManualRefundTask: SHARED,
  PaymentTransaction: SHARED,
  PaymentRefund: SHARED,
  UnrecognisedStripePayment: OPERATIONAL,
  // A card dispute is the payer's claim against a capture, keyed by Stripe ids and
  // a booking id: the payer need not be the subject (#4911).
  StripeDispute: OPERATIONAL,
  RateLimitCounter: OPERATIONAL,
  LoginThrottle: OPERATIONAL,
  AlertCooldown: OPERATIONAL,
  OwedNotice: OPERATIONAL,
  MemberNotification: "additionalRecords.MemberNotification",
  PaymentRecoveryOperation: OPERATIONAL,
  // The same financial evidence as a refund row: a payment that may be shared,
  // a Stripe refund id, and the officer who answered. Not filtered to one subject.
  CardRefundDashboardAnswer: SHARED,
  PromoRedemption: "additionalRecords.PromoRedemption",
  PromoRedemptionAllocation: "additionalRecords.PromoRedemptionAllocation",
  PromoRedemptionGuestTarget: SHARED,
  PromoCodeAssignment: "additionalRecords.PromoCodeAssignment",
  ChoreAssignment: "choreAssignments",
  BookingWaitlistAlternateLodge: SHARED,
  WaitlistRefusalReceipt: SHARED,
  HostingCoverageIncident: SHARED,
  HostingCoverageReevaluation: "additionalRecords.HostingCoverageReevaluation",
  IntegrationCredential: SECRET,
  IntegrationWizardProgress: CLUB_CONFIG,
  FinanceSyncRun: "additionalRecords.FinanceSyncRun",
  FinanceSnapshot: OPERATIONAL,
  XeroSyncOperation: OPERATIONAL,
  XeroObjectLink: OPERATIONAL,
  XeroInboundEvent: OPERATIONAL,
  XeroApiUsageEvent: OPERATIONAL,
  XeroAdminCache: OPERATIONAL,
  WhakapapaReportCache: OPERATIONAL,
  XeroContactCache: OPERATIONAL,
  XeroContactGroupMembershipCache: OPERATIONAL,
  ProcessedWebhookEvent: OPERATIONAL,
  WebhookLog: OPERATIONAL,
  AuditLog: "auditLog",
  SetupProgress: CLUB_CONFIG,
  AiAssistantUsageEvent: "additionalRecords.AiAssistantUsageEvent",
  AiAssistantSettings: CLUB_CONFIG,
  AiSpendCurrencySettings: CLUB_CONFIG,
  DiagnosticsSettings: CLUB_CONFIG,
  DiagnosticsUsageEvent: OPERATIONAL,
  ClubModuleSettings: CLUB_CONFIG,
  OtherLodge: CLUB_CONFIG,
  ServerNzSettings: CLUB_CONFIG,
  MirotalkSettings: CLUB_CONFIG,
  BounceMailboxSettings: CLUB_CONFIG,
  LodgeSettings: CLUB_CONFIG,
  EmailMessageSetting: CLUB_CONFIG,
  ClubIdentitySettings: CLUB_CONFIG,
  PrivacyHostingSettings: CLUB_CONFIG,
  ClubTimeSettings: CLUB_CONFIG,
  ClubFormatSettings: CLUB_CONFIG,
  ClubTaxSettings: CLUB_CONFIG,
  XeroTaxCategoryMapping: CLUB_CONFIG,
  XeroTaxOverrideMismatch: OPERATIONAL,
  LoginSecuritySetting: CLUB_CONFIG,
  AnalyticsSettings: CLUB_CONFIG,
  EmailTemplateOverride: CLUB_CONFIG,
  BookingMessageOverride: CLUB_CONFIG,
  InternetBankingPaymentSettings: CLUB_CONFIG,
  PageContent: CLUB_CONFIG,
  MediaImage: "photos",
  SiteBanner: CLUB_CONFIG,
  Notice: SHARED,
  NoticeAudience: "additionalRecords.NoticeAudience",
  NoticeReadReceipt: "additionalRecords.NoticeReadReceipt",
  ClubPost: "posts",
  ClubPostImage: SHARED,
  ClubPostReport: SHARED,
  ClubPostSettings: CLUB_CONFIG,
  NotificationDeliveryPolicy: SHARED,
  MembershipCancellationSetting: CLUB_CONFIG,
  BookingModification: "additionalRecords.BookingModification",
  EditReviewChargeRaiseClaim: SHARED,
  BookingChangeRequest: "changeRequests",
  // ALP-1093: when the subject's own presses made a booking, for anyone.
  BookingCreateRequest: "additionalRecords.BookingCreateRequest",
  PolicyExceptionReservationNight: SHARED,
  NewBookingPolicyExceptionRequest: "additionalRecords.NewBookingPolicyExceptionRequest",
  EmailLog: "emailLog",
  EmailSuppression: "emailSuppressions",
  IssueReport: "issueReports",
  CronJobRun: OPERATIONAL,
  BackupRun: OPERATIONAL,
  HutLeaderAssignment: "hutLeaderAssignments",
  MemberLodgeAccess: "additionalRecords.MemberLodgeAccess",
  LodgeInstruction: CLUB_CONFIG,
  SiteContent: CLUB_CONFIG,
  GuestChoreToken: SECRET,
  FamilyGroup: "familyGroups",
  FamilyGroupMember: "familyGroups",
  HiddenFamilySuggestion: SHARED,
  FamilyGroupJoinRequest: "additionalRecords.FamilyGroupJoinRequest",
  MemberPartnerLink: "partnerLinks",
  MemberParentPartnerExclusion: SHARED,
  NotificationPreference: "notificationPreferences",
  DeletionRequest: "additionalRecords.DeletionRequest",
  MemberCredit: "credits",
  MemberCreditNoteAllocation: "credits",
  AdminCreditAdjustmentRequest: "additionalRecords.AdminCreditAdjustmentRequest",
  AdminCreditDeductionCorrection: "additionalRecords.AdminCreditDeductionCorrection",
  AdminCreditDeductionCorrectionLine: "additionalRecords.AdminCreditDeductionCorrectionLine",
  // #4988: the subject posted or reversed an opening-credit batch. The credit
  // rows a batch gave the subject are already in `credits`.
  OpeningCreditBatch: "additionalRecords.OpeningCreditBatch",
  // #5204: keyed by Xero contact; the rows matched by the member's xeroContactId.
  XeroCashCredit: "additionalRecords.XeroCashCredit",
  MemberCreditCashAllocation: "credits",
  MemberCreditCashReturn: "credits",
  PublicContentSettings: CLUB_CONFIG,
  RefundRequest: "refundRequests",
  CommitteeRole: CLUB_CONFIG,
  CommitteeAssignment: "additionalRecords.CommitteeAssignment",
  MemberInduction: "inductions",
  MemberInductionSignOff: "additionalRecords.MemberInductionSignOff",
  MemberInductionAssignedSigner: "additionalRecords.MemberInductionAssignedSigner",
  MembershipNominationSettings: CLUB_CONFIG,
  MembershipLockoutSettings: CLUB_CONFIG,
  CalendarEvent: SHARED,
  CalendarEventSeries: SHARED,
  MaintenanceReportSettings: CLUB_CONFIG,
  MaintenanceReport: "maintenanceReports",
  MaintenanceReportAnswer: "maintenanceReports",
  LodgeMaintenanceReportToken: SECRET,
  EnvironmentSafetySettings: CLUB_CONFIG,
  XeroSandboxContactContainment: OPERATIONAL,
  Organisation: SHARED,
  OrganisationContact: "additionalRecords.OrganisationContact",
  SchoolMemberClassification: "additionalRecords.SchoolMemberClassification",
  BookingLedgerLine: SHARED,
  PrivacyRetentionSettings: CLUB_CONFIG,
  MemberMoneyEvent: "moneyLines",
  MemberMoneyJournal: "moneyLines",
  MemberMoneySourceLink: SHARED,
  MemberMoneyLine: "moneyLines",
  MemberMoneyObligation: "additionalRecords.MemberMoneyObligation",
  MemberMoneyApplication: SHARED,
  MemberMoneySourcePosting: SHARED,
  MemberMoneyRefundReservation: SHARED,
  MemberMoneyRefundReservationRelease: SHARED,
  // #4525 (Ledger M13): a booking invoice's export manifest and its coverage
  // rows, keyed by booking and journal component like the ledger links above.
  MemberMoneyExportManifest: SHARED,
  MemberMoneyExportCoverage: SHARED,
  MemberMoneyExportCoverageRelease: SHARED,
  // #4520: Stripe's own balance transaction, keyed by a payment intent rather than a member.
  StripeBalanceTransactionEvidence: OPERATIONAL,
  // #4997: the Xero poster's switch is club configuration that names who last saved it.
  StripeXeroPostingSettings: CLUB_CONFIG,
  // ALP-653: the member's own AI app connections are listed; the codes and
  // tokens behind them are secrets, and the policy is club configuration.
  McpGrant: "additionalRecords.McpGrant",
  McpAuthCode: SECRET,
  McpToken: SECRET,
  McpSettings: CLUB_CONFIG,
  // Food orders (PR #5143): the subject's own orders and their lines.
  FoodOrderSettings: CLUB_CONFIG,
  FoodOrder: "additionalRecords.FoodOrder",
  FoodOrderItem: "additionalRecords.FoodOrderItem",
} as const satisfies Record<PersonalModel, Placement>;

/** The models that have their own list under `additionalRecords`. */
export type AdditionalRecordModel = {
  [K in keyof typeof SUBJECT_ACCESS_EXPORT_COVERAGE]:
    (typeof SUBJECT_ACCESS_EXPORT_COVERAGE)[K] extends `additionalRecords.${string}` ? K : never;
}[keyof typeof SUBJECT_ACCESS_EXPORT_COVERAGE];

/** What the file says it leaves out, and why. Derived from the map, never kept by hand. */
export const SUBJECT_ACCESS_EXPORT_EXCLUSIONS = {
  fields: [
    "Password hashes, second-factor secrets, recovery codes and sign-in tokens: security secrets, existence disclosed on request.",
    "Sign-in and two-factor settings, lockouts and their timestamps, and officers' reasons recorded on your membership: the privacy officer supplies what is yours on request.",
    "Other people's details, except the names, age tiers and prices of the guests on bookings you made; private officer notes; the bodies of emails: the privacy officer supplies what is yours on request.",
    "When your email address is shared with another member record, records filed only by that address (applications, requests, the email log): see emailKeyedRecords, and ask the privacy officer.",
    "Records held by Stripe, Xero, the email provider and in backups: ask the privacy officer.",
  ],
  models: Object.fromEntries(
    Object.entries(SUBJECT_ACCESS_EXPORT_COVERAGE).flatMap(([model, placement]) =>
      typeof placement === "string" ? [] : [[model, placement.excluded]],
    ),
  ) as Readonly<Record<string, string>>,
};
