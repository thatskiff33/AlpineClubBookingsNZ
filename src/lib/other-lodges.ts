import type { OtherLodge, OtherLodgeRoomType, Prisma } from "@prisma/client";
import { z } from "zod";
import { formatDateOnly, parseDateOnly } from "@/lib/date-only";
import { dateOnlyStringSchema } from "@/lib/date-only-schema";
import { isHttpUrl } from "@/lib/http-url";
import { hasNoNul, POSTGRES_TEXT_NUL_MESSAGE } from "@/lib/postgres-text-schema";
import type { ServerVersionStatus } from "@/lib/servernz-api-version";
import { storedDateOnly } from "@/lib/stored-calendar-day";

// Helpers for the external / partner lodge registry (Admin -> Lodges). These
// rows are NOT the club's own lodges (see @/lib/lodges) — they carry no slug,
// booking capacity, scoping, or relations. `bedCapacity` is informational only.
// The registry feeds the non-member "which lodge are you a member of"
// drop-down, which is why the name column is unique.
//
// THE FIELD LISTS BELOW ARE THE ONE PLACE A LODGE'S DATA COLUMNS ARE NAMED
// (`INV-SSOT-001`, triyder/AlpineClubBookingsNZ#50). The admin select, the serializer, the admin create and
// PATCH schemas, the central-server upload projection, the pull schema, the
// download merge and its "differs" comparison all derive from them, so a column
// added here is carried by every one of those, and a column added anywhere else
// is carried by none. Before triyder/AlpineClubBookingsNZ#50 the sync named the five original columns by
// hand in four places and the admin panel kept a hand-copied type; this is the
// fix for that drift, so do not add a second copy. `OTHER_LODGE_BOUNDS` is the
// same rule for the lengths: the zod shapes and the panel's inputs both read it.

/** The free-text columns: trimmed, blank folds to null. */
export const OTHER_LODGE_TEXT_FIELDS = [
  "location",
  "bookingOfficerName",
  "bookingOfficerEmail",
  "bookingOfficerPhone",
  "siteUrl",
  "cancellationPeriod",
] as const;

/** The yes/no facilities. Every one defaults to no on an existing row. */
export const OTHER_LODGE_BOOLEAN_FIELDS = [
  "requiresLodgeCustodian",
  "freeWifi",
  "quietRoom",
  "dryingRoom",
  "sharedKitchen",
  "wheelchairAccessible",
  "breakfastIncluded",
  "lunchIncluded",
  "dinnerIncluded",
  "skiWorkshopArea",
  "gamesRoom",
] as const;

/** The whole-number columns: each null or 0..`wholeNumberMax`. */
export const OTHER_LODGE_WHOLE_NUMBER_FIELDS = [
  "bedCapacity",
  "doubleBeds",
  "singleBeds",
  "minutesWalkToLodge",
] as const;

/** Whether guests sleep in private rooms or dormitories (server API 2.1). */
export const OTHER_LODGE_ROOM_TYPES = [
  "ROOM",
  "DORMITORY",
] as const satisfies readonly OtherLodgeRoomType[];

/** The `@db.Date` season starts and ends (triyder/AlpineClubBookingsNZ#75): calendar dates, never instants (`INV-DATE-026`). */
export const OTHER_LODGE_DATE_FIELDS = [
  "winterSeasonStart",
  "winterSeasonEnd",
  "summerSeasonStart",
  "summerSeasonEnd",
] as const;

/**
 * The non-member rates (server API 2.2, triyder/AlpineClubBookingsNZ#61): per person per night, in the
 * club's currency incl. GST, a winter and a summer rate for each age group (triyder/AlpineClubBookingsNZ#77).
 * The club's currency because they are typed here or filled from the club's own
 * Fees page (`other-lodge-fees-sync.ts`), and nothing converts them; the central
 * server carries each as a plain number with no currency (#5748). Stored and
 * handled here as INTEGER CENTS (INV-MONEY-001); the central server carries
 * whole units with a decimal fraction, and `@/lib/servernz-rate` is the only
 * place the two meet. Display only — nothing is charged from them.
 */
export const OTHER_LODGE_RATE_FIELDS = [
  "winterRateUnder5Cents",
  "winterRate5To11Cents",
  "winterRate12To17Cents",
  "winterRateAdultCents",
  "summerRateUnder5Cents",
  "summerRate5To11Cents",
  "summerRate12To17Cents",
  "summerRateAdultCents",
] as const;

/** Every data column a lodge carries besides its id, name and timestamps. */
export const OTHER_LODGE_DATA_FIELDS = [
  ...OTHER_LODGE_TEXT_FIELDS,
  ...OTHER_LODGE_WHOLE_NUMBER_FIELDS,
  "roomType",
  ...OTHER_LODGE_BOOLEAN_FIELDS,
  ...OTHER_LODGE_DATE_FIELDS,
  ...OTHER_LODGE_RATE_FIELDS,
] as const;

export type OtherLodgeTextField = (typeof OTHER_LODGE_TEXT_FIELDS)[number];
export type OtherLodgeBooleanField = (typeof OTHER_LODGE_BOOLEAN_FIELDS)[number];
export type OtherLodgeWholeNumberField = (typeof OTHER_LODGE_WHOLE_NUMBER_FIELDS)[number];
export type OtherLodgeDateField = (typeof OTHER_LODGE_DATE_FIELDS)[number];
export type OtherLodgeRateField = (typeof OTHER_LODGE_RATE_FIELDS)[number];
export type OtherLodgeDataField = (typeof OTHER_LODGE_DATA_FIELDS)[number];

/**
 * COMPILE-TIME EXHAUSTIVENESS. `Pick<OtherLodge, OtherLodgeDataField>` below
 * already fails when a listed name is not a column; this is the other
 * direction — a column added to the Prisma model and NOT to the lists above
 * would be stored and uploaded by nothing and editable nowhere, silently. The
 * generated `OtherLodge` type is scalar-only (relations such as `amenities` are
 * not on it), so the only columns excused are the identity and timestamp ones
 * — `centralId` (triyder/AlpineClubBookingsNZ#64) is identity too: the central server's key for the row,
 * written by the download merge, never edited or uploaded as data — and
 * `hiddenAt` (triyder/AlpineClubBookingsNZ#58) is lifecycle, and `ratesFromFees` (triyder/AlpineClubBookingsNZ#77) a local setting.
 * When the check fails, the annotation names the unlisted column.
 */
type UnlistedOtherLodgeColumn = Exclude<
  keyof OtherLodge,
  "id" | "name" | "centralId" | "hiddenAt" | "ratesFromFees" | "createdAt" | "updatedAt" | OtherLodgeDataField
>;
const EVERY_OTHER_LODGE_COLUMN_IS_LISTED: [UnlistedOtherLodgeColumn] extends [never]
  ? true
  : { unlistedColumn: UnlistedOtherLodgeColumn } = true;
// Referenced so the compile-time check is not an unused binding; no runtime meaning.
void EVERY_OTHER_LODGE_COLUMN_IS_LISTED;

/**
 * The length bounds, read by the zod shapes AND by the panel's `maxLength`
 * attributes, so the editor cannot quietly hold a different limit from the API.
 * They match the central server's columns, which is what the pull schema is
 * held to as well (see `servernz-api.ts`).
 */
export const OTHER_LODGE_BOUNDS = {
  name: 120,
  location: 300,
  bookingOfficerName: 200,
  bookingOfficerEmail: 320,
  bookingOfficerPhone: 50,
  /** Every whole-number field: bed counts and the walk in, in minutes. */
  wholeNumberMax: 100_000,
  siteUrl: 500,
  cancellationPeriod: 200,
  amenityName: 120,
  amenityDescription: 1000,
  /** Every rate, in cents: the server's 99999.99 dollars, and the column CHECK. */
  rateCentsMax: 9_999_999,
} as const;

export const AMENITIES_PER_LODGE_MAX = 50;

/** `{ column: true }` for every data column, for a Prisma `select`. */
export const OTHER_LODGE_DATA_SELECT = Object.fromEntries(
  OTHER_LODGE_DATA_FIELDS.map((field) => [field, true] as const),
) as { readonly [K in OtherLodgeDataField]: true } satisfies Prisma.OtherLodgeSelect;

/** The amenity relation as every reader selects it: name-ordered, two columns. */
export const otherLodgeAmenitiesSelect = {
  select: { name: true, description: true },
  orderBy: { name: "asc" },
} as const;

/**
 * The lodges this site offers (triyder/AlpineClubBookingsNZ#58): not hidden. A hidden lodge — deleted on
 * the central server, or hidden by an administrator — keeps its row for the
 * bookings and requests that name it, and is left out of every list and
 * drop-down that offers a lodge to choose.
 */
export const visibleOtherLodgeWhere = { hiddenAt: null } satisfies Prisma.OtherLodgeWhereInput;
// Where a lodge is chosen from a list, its label (triyder/AlpineClubBookingsNZ#69: names may repeat).
import { otherLodgeChoiceLabel } from "@/lib/other-lodge-choice-label";
export { otherLodgeChoiceLabel, otherLodgeNameWithLocation, withOtherLodgeChoiceLabels } from "@/lib/other-lodge-choice-label";
/** Which lodges a drop-down offers: the visible ones, plus `keepId` (the one a
 * record being edited already names, even hidden), never offered to anything new. */
export const otherLodgeChoicesWhere = (keepId: string | null): Prisma.OtherLodgeWhereInput =>
  keepId ? { OR: [visibleOtherLodgeWhere, { id: keepId }] } : visibleOtherLodgeWhere;

/**
 * The ONE rule for "the central server does not list this lodge" (triyder/AlpineClubBookingsNZ#64): once
 * a whole-registry download has keyed the registry (`otherLodgesKeyedAt`), a
 * row still without a central id. Read by the admin list (the panel's mark)
 * and by the Hide route (triyder/AlpineClubBookingsNZ#58), so the two cannot disagree.
 */
export function isNotOnCentralServer(
  lodge: { centralId: string | null },
  keyedAt: string | null,
): boolean {
  return Boolean(keyedAt) && !lodge.centralId;
}

export const otherLodgeSelect = {
  id: true,
  name: true,
  centralId: true,
  ratesFromFees: true,
  ...OTHER_LODGE_DATA_SELECT,
  amenities: otherLodgeAmenitiesSelect,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.OtherLodgeSelect;

export interface OtherLodgeAmenity {
  name: string;
  description: string | null;
}

/** A lodge's data columns as Prisma reads them (dates as `Date`). */
export type OtherLodgeDataRecord = Pick<OtherLodge, OtherLodgeDataField>;

export type OtherLodgeRecord = Pick<
  OtherLodge,
  "id" | "name" | "centralId" | "ratesFromFees" | OtherLodgeDataField | "createdAt" | "updatedAt"
> & { amenities: OtherLodgeAmenity[] };

/**
 * A lodge's data columns on the wire: what the admin API returns, what the
 * panel edits, and what is uploaded to the central server. Dates are
 * `YYYY-MM-DD` strings so a calendar day crosses JSON without a time zone.
 */
export type SerializedOtherLodgeData = { [K in OtherLodgeTextField]: string | null } & {
  [K in OtherLodgeWholeNumberField]: number | null;
} & { roomType: OtherLodgeRoomType | null } & {
  [K in OtherLodgeBooleanField]: boolean;
} & {
  [K in OtherLodgeDateField]: string | null;
} & {
  [K in OtherLodgeRateField]: number | null;
};

export interface SerializedOtherLodge extends SerializedOtherLodgeData {
  id: string;
  name: string;
  amenities: OtherLodgeAmenity[];
  createdAt: string;
  updatedAt: string;
}

export function serializeOtherLodgeData(
  lodge: OtherLodgeDataRecord,
): SerializedOtherLodgeData {
  const data: Record<string, unknown> = {};
  for (const field of OTHER_LODGE_TEXT_FIELDS) data[field] = lodge[field];
  for (const field of OTHER_LODGE_WHOLE_NUMBER_FIELDS) data[field] = lodge[field];
  data.roomType = lodge.roomType;
  for (const field of OTHER_LODGE_BOOLEAN_FIELDS) data[field] = lodge[field];
  for (const field of OTHER_LODGE_DATE_FIELDS) {
    // A `@db.Date` read is a date-only value, which is `formatDateOnly`'s
    // receiver contract (INV-DATE-026); it is never an instant.
    const value = lodge[field];
    data[field] = value ? formatDateOnly(value) : null;
  }
  for (const field of OTHER_LODGE_RATE_FIELDS) data[field] = lodge[field];
  return data as SerializedOtherLodgeData;
}

/** The serialized data without the rates, for a wire that names them differently. */
export function omitRateFields(
  data: SerializedOtherLodgeData,
): Omit<SerializedOtherLodgeData, OtherLodgeRateField> {
  const rest: Record<string, unknown> = { ...data };
  for (const field of OTHER_LODGE_RATE_FIELDS) delete rest[field];
  return rest as Omit<SerializedOtherLodgeData, OtherLodgeRateField>;
}

export function serializeOtherLodgeAmenities(
  amenities: ReadonlyArray<OtherLodgeAmenity>,
): OtherLodgeAmenity[] {
  return amenities.map((a) => ({ name: a.name, description: a.description }));
}

export function serializeOtherLodge(lodge: OtherLodgeRecord): SerializedOtherLodge {
  return {
    id: lodge.id,
    name: lodge.name,
    ...serializeOtherLodgeData(lodge),
    amenities: serializeOtherLodgeAmenities(lodge.amenities),
    createdAt: lodge.createdAt.toISOString(),
    updatedAt: lodge.updatedAt.toISOString(),
  };
}

// Alphabetical: the registry is presented as a name-first list and will back a
// name-ordered drop-down. Tie-break on id so paging/order is deterministic.
export function otherLodgeOrderBy() {
  return [{ name: "asc" }, { id: "asc" }] satisfies Prisma.OtherLodgeOrderByWithRelationInput[];
}

// Trim to a stored value, folding blank/whitespace-only input to null so an
// "empty" optional field never persists as "".
export function normalizeOtherLodgeText(value: string | null | undefined) {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

// ── Validation ─────────────────────────────────────────────────────────────
//
// One shape for the admin create and PATCH routes AND for the rows the central
// server sends: the remote is held to exactly the bounds the club's own officer
// is held to, no looser and no tighter (see `servernz-api.ts` for why). The
// rates differ only in form (triyder/AlpineClubBookingsNZ#61): cents here and on the admin route, dollars
// on the wire, so the pull takes `otherLodgeCommonDataShape` and adds the
// server's dollar rates from `@/lib/servernz-rate`, held to the same bound.

const blankToNull = (value: unknown) =>
  typeof value === "string" && value.trim() === "" ? null : value;

// Every text schema here refuses NUL (`postgres-text-schema.ts`). In the
// download merge a stored NUL would throw mid-loop, leave the cursor unmoved
// and stall every later pull on the same row; refused here it drops that one
// row (counted), and on the admin routes it is a 400.

/** A trimmed string of at most `max` characters, with no NUL. */
function boundedText(max: number) {
  return z.string().trim().max(max).refine(hasNoNul, POSTGRES_TEXT_NUL_MESSAGE);
}

/** The lodge name: required, unique in the registry, bounded like every text. */
export const otherLodgeNameSchema = boundedText(OTHER_LODGE_BOUNDS.name).min(1);

// An optional email that treats blank input as "not set": the admin form sends
// "" for a cleared field, and "" is not a valid email — fold it to null before
// the format check so clearing the field is not a validation error.
const optionalEmail = z.preprocess(
  blankToNull,
  boundedText(OTHER_LODGE_BOUNDS.bookingOfficerEmail).email().nullable().optional(),
);

// A real calendar date as `YYYY-MM-DD`, trimmed first: the kernel's check
// refuses `2026-02-30`, which a bare pattern would pass and `Date.parse` would
// roll into March.
const dateOnlyField = z.preprocess(
  blankToNull,
  z.string().trim().pipe(dateOnlyStringSchema).nullable().optional(),
);

const amenityInputSchema = z
  .object({
    name: boundedText(OTHER_LODGE_BOUNDS.amenityName).min(1),
    description: z.preprocess(
      blankToNull,
      boundedText(OTHER_LODGE_BOUNDS.amenityDescription).nullable().optional(),
    ),
  })
  .strict();

/** The whole amenity set for a lodge. Names are unique, ignoring case. */
export const amenitiesInputSchema = z
  .array(amenityInputSchema)
  .max(AMENITIES_PER_LODGE_MAX)
  .refine(
    (list) =>
      new Set(list.map((a) => a.name.trim().toLowerCase())).size === list.length,
    "Amenity names must be unique within a lodge",
  );

export type OtherLodgeAmenityInput = z.infer<typeof amenityInputSchema>;

// Informational counts about the partner lodge (beds, and the walk in, in
// minutes); non-negative, capped well above any real lodge so a fat-fingered
// value is caught but real ones pass. The central server holds the same bound.
const wholeNumberShape = Object.fromEntries(
  OTHER_LODGE_WHOLE_NUMBER_FIELDS.map((field) => [
    field,
    z.number().int().min(0).max(OTHER_LODGE_BOUNDS.wholeNumberMax).nullable().optional(),
  ]),
) as {
  [K in OtherLodgeWholeNumberField]: z.ZodOptional<z.ZodNullable<z.ZodNumber>>;
};

const booleanShape = Object.fromEntries(
  OTHER_LODGE_BOOLEAN_FIELDS.map((field) => [field, z.boolean().optional()]),
) as { [K in OtherLodgeBooleanField]: z.ZodOptional<z.ZodBoolean> };

// The rates as the ADMIN route takes them: integer cents, already converted
// from what the officer typed by `parseDecimalDollarsToCents` in the panel.
// The pull does not use this: the server sends dollars, which
// `@/lib/servernz-rate` checks and converts at the wire (INV-MONEY-003).
const rateCentsShape = Object.fromEntries(
  OTHER_LODGE_RATE_FIELDS.map((field) => [
    field,
    z.number().int().min(0).max(OTHER_LODGE_BOUNDS.rateCentsMax).nullable().optional(),
  ]),
) as { [K in OtherLodgeRateField]: z.ZodOptional<z.ZodNullable<z.ZodNumber>> };

/**
 * Every data column EXCEPT the rates, each OPTIONAL: a key left out means
 * "leave the stored value alone" — on a PATCH, and on a pull from a central
 * server that does not yet send that field. It never means "set to null/false".
 * Shared by the admin route and the pull; the rates differ between the two
 * (cents here, dollars on the wire), so each adds its own.
 */
export const otherLodgeCommonDataShape = {
  location: boundedText(OTHER_LODGE_BOUNDS.location).nullable().optional(),
  bookingOfficerName: boundedText(OTHER_LODGE_BOUNDS.bookingOfficerName)
    .nullable()
    .optional(),
  bookingOfficerEmail: optionalEmail,
  bookingOfficerPhone: boundedText(OTHER_LODGE_BOUNDS.bookingOfficerPhone)
    .nullable()
    .optional(),
  ...wholeNumberShape,
  roomType: z.enum(OTHER_LODGE_ROOM_TYPES).nullable().optional(),
  // Held to http(s) only, because the PULL shares this shape: a lodge the
  // server already holds with an odd address still arrives (shown as text).
  // The admin edit is held to the stricter rule (triyder/AlpineClubBookingsNZ#55, its PATCH route).
  siteUrl: z.preprocess(
    blankToNull,
    boundedText(OTHER_LODGE_BOUNDS.siteUrl)
      .refine(isHttpUrl, "Booking page URL must start with http:// or https://")
      .nullable()
      .optional(),
  ),
  cancellationPeriod: boundedText(OTHER_LODGE_BOUNDS.cancellationPeriod)
    .nullable()
    .optional(),
  ...booleanShape,
  ...(Object.fromEntries(OTHER_LODGE_DATE_FIELDS.map((f) => [f, dateOnlyField])) as Record<OtherLodgeDateField, typeof dateOnlyField>),
};

/** Every data column as the admin route takes it: the common shape plus rates in cents. */
export const otherLodgeDataShape = {
  ...otherLodgeCommonDataShape,
  ...rateCentsShape,
};

export type OtherLodgeDataInput = z.infer<z.ZodObject<typeof otherLodgeDataShape>>;

/** The Prisma column values for whichever data fields were PROVIDED. */
export type OtherLodgeDataColumns = Partial<OtherLodgeDataRecord>;

/**
 * Validated input to column values: text trimmed with blank folded to null,
 * dates parsed to the UTC-midnight encoding a `@db.Date` column stores. A key
 * absent from the input stays absent, so a partial update never clears a
 * column it did not mention.
 */
export function otherLodgeDataColumns(
  input: OtherLodgeDataInput,
): OtherLodgeDataColumns {
  const data: Record<string, unknown> = {};
  for (const field of OTHER_LODGE_TEXT_FIELDS) {
    if (input[field] !== undefined) data[field] = normalizeOtherLodgeText(input[field]);
  }
  for (const field of OTHER_LODGE_WHOLE_NUMBER_FIELDS) {
    if (input[field] !== undefined) data[field] = input[field];
  }
  if (input.roomType !== undefined) data.roomType = input.roomType;
  for (const field of OTHER_LODGE_BOOLEAN_FIELDS) {
    if (input[field] !== undefined) data[field] = input[field];
  }
  for (const field of OTHER_LODGE_DATE_FIELDS) {
    const value = input[field];
    if (value !== undefined) data[field] = value ? parseDateOnly(value) : null;
  }
  for (const field of OTHER_LODGE_RATE_FIELDS) {
    if (input[field] !== undefined) data[field] = input[field];
  }
  return data as OtherLodgeDataColumns;
}

/**
 * True when the PROVIDED columns would change what is stored. Only keys present
 * in `data` are compared, so an omitted field never counts as a change. Dates
 * compare as the calendar day they encode, through `storedDateOnly`, never as
 * two `Date` object identities.
 */
export function otherLodgeDataDiffers(
  data: OtherLodgeDataColumns,
  existing: OtherLodgeDataRecord,
): boolean {
  return (Object.keys(data) as OtherLodgeDataField[]).some((key) => {
    const next = data[key];
    const current = existing[key];
    if (next instanceof Date || current instanceof Date) {
      const a = next instanceof Date ? storedDateOnly(next).getTime() : null;
      const b = current instanceof Date ? storedDateOnly(current).getTime() : null;
      return a !== b;
    }
    return next !== current;
  });
}

// ── Ownership (triyder/AlpineClubBookingsNZ#52) ────────────────────────────────────────────────────────
//
// Which lodges are THIS club's own is decided on the central server, mapped to
// the API key this site uses, and handed back on every pull as `ownLodges`
// (`{ id, name }`). The site stores that list on
// `ServerNzSettings.otherLodgesOwnedLodges` and everything that asks "may this
// lodge be changed here?" asks `ownsOtherLodge` below — the admin PATCH route,
// the upload projection, the committee officer sync and the panel's buttons —
// so there is one answer (INV-SSOT-001). BY CENTRAL ID (triyder/AlpineClubBookingsNZ#69): two lodges may
// share a name, so a name cannot say which one is ours.

/** Upper bound on the owned list, so a hostile server cannot stream forever. */
export const OWNED_OTHER_LODGE_NAMES_MAX = 100;

/**
 * The owned lodges with their permanent central ids (server API 2.2 `ownLodges`,
 * triyder/AlpineClubBookingsNZ#62), bounded in count. The id is the central server's lodge id: the stable
 * key this site matches its own lodges by, because a name can be changed and
 * two lodges may share one (triyder/AlpineClubBookingsNZ#69). Three states, see `OwnedOtherLodges`.
 */
export const OWNED_CENTRAL_LODGE_ID_MAX = 64;

/**
 * A central server lodge id as this site accepts one, wherever it arrives: in
 * the pull's `ownLodges` (triyder/AlpineClubBookingsNZ#62) and on each pulled lodge, where it keys the
 * local row (triyder/AlpineClubBookingsNZ#64). Non-empty, within the columns' bound, no padding, no NUL.
 */
export const centralLodgeIdSchema = z
  .string()
  .min(1)
  .max(OWNED_CENTRAL_LODGE_ID_MAX)
  .refine((value) => value.trim() === value, "A central lodge id has no surrounding spaces")
  .refine(hasNoNul, POSTGRES_TEXT_NUL_MESSAGE);

export const ownedCentralLodgesSchema = z
  .array(
    z.object({
      id: centralLodgeIdSchema,
      name: otherLodgeNameSchema,
    }),
  )
  .max(OWNED_OTHER_LODGE_NAMES_MAX)
  .refine(
    (list) => new Set(list.map((l) => l.id)).size === list.length,
    "Each owned lodge id appears once",
  );
export type OwnedCentralLodge = { id: string; name: string };

/**
 * The owned list in its three states: `null` when the server has never said
 * (not connected, or never downloaded), `[]` when it said the club owns
 * nothing, otherwise the owned lodges.
 */
export type OwnedOtherLodges = ReadonlyArray<OwnedCentralLodge> | null;

/** The owned lodges' names, for the panel's notes (the admin list response). */
export type OwnedOtherLodgeNames = string[] | null;

/** The fields `ownsOtherLodge` decides on. */
type OwnershipKey = { centralId: string | null };

/**
 * True when this lodge's name may be changed here (triyder/AlpineClubBookingsNZ#64): it is the club's own
 * AND keyed by its central id, so the upload can send the id and the server
 * renames its lodge rather than creating a second one. The one rule, read by
 * the admin serializer (the panel's field) and the PATCH route.
 */
export function canRenameOtherLodge(owned: OwnedOtherLodges, lodge: OwnershipKey): boolean {
  return ownsOtherLodge(owned, lodge) && Boolean(lodge.centralId);
}

/**
 * True when the central server has said this lodge is the club's own: its
 * central id is in the owned list. BY ID ONLY (triyder/AlpineClubBookingsNZ#69): a row not yet keyed by a
 * central id is never ours, because another row of the same name may be — the
 * download keys it first. A name is never consulted.
 */
export function ownsOtherLodge(owned: OwnedOtherLodges, lodge: OwnershipKey): boolean {
  const { centralId } = lodge;
  return owned !== null && Boolean(centralId) && owned.some((o) => o.id === centralId);
}

/**
 * The label of the button that opens the editor for an owned lodge: "Edit my
 * Lodge" when the club owns exactly one, otherwise the lodge is named so the
 * buttons can be told apart.
 */
export function ownedOtherLodgeEditLabel(
  owned: ReadonlyArray<{ name: string; location: string | null }>,
  lodge: { name: string; location: string | null },
): string {
  // Two of ours may share a name (triyder/AlpineClubBookingsNZ#69): the location tells the buttons apart.
  return owned.length === 1 ? "Edit my Lodge" : `Edit ${otherLodgeChoiceLabel(lodge, owned)}`;
}

/**
 * The `code` on the PATCH route's 403 when the refusal is about ownership
 * rather than the administrator's permissions, so the panel can show the
 * route's own explanation instead of the generic view-only message.
 */
export const OTHER_LODGE_NOT_OWNED_CODE = "OTHER_LODGE_NOT_OWNED";

/**
 * A lodge as the ADMIN list carries it: every serialized field, but the
 * booking officer's PHONE only for a lodge this club owns — another club's
 * officer's number is not sent to the browser at all (triyder/AlpineClubBookingsNZ#52). `owned` is the
 * route's answer from `ownsOtherLodge`, so the panel never re-derives it.
 */
export type AdminOtherLodge = Omit<SerializedOtherLodge, "bookingOfficerPhone"> & {
  bookingOfficerPhone?: string | null;
  owned: boolean;
  /** Owned AND keyed by a central id, so a new name renames it there (triyder/AlpineClubBookingsNZ#64). */
  renamable: boolean;
  /** Owned only (triyder/AlpineClubBookingsNZ#77): rates and dates from the Fees page, and why they cannot be, if so. */
  ratesFromFees?: boolean;
  feesProblem?: string;
  /**
   * Set only for a row the central server no longer has (triyder/AlpineClubBookingsNZ#64): unkeyed after
   * the registry was keyed. What still cites it, for the owner to assess.
   */
  notOnCentralServer?: OtherLodgeReferences;
};

/** How many bookings and booking requests cite a lodge. */
export interface OtherLodgeReferences {
  bookings: number;
  bookingRequests: number;
}

/**
 * The admin list response: the rows, the owned list in its three states, and
 * whether syncing with the central server is paused for version (triyder/AlpineClubBookingsNZ#49) - the
 * panel shows a note linking to setup while it is. Read from the stored
 * answer; this route never contacts the server.
 */
export interface AdminOtherLodgesResponse {
  otherLodges: AdminOtherLodge[];
  ownedLodgeNames: OwnedOtherLodgeNames;
  serverVersionStatus: ServerVersionStatus;
}

export function serializeOtherLodgeForAdmin(
  lodge: OtherLodgeRecord,
  owned: OwnedOtherLodges,
  notOnCentralServer?: OtherLodgeReferences,
): AdminOtherLodge {
  const { bookingOfficerPhone, ...rest } = serializeOtherLodge(lodge);
  const extra = notOnCentralServer ? { notOnCentralServer } : {};
  return ownsOtherLodge(owned, lodge)
    ? { ...rest, bookingOfficerPhone, owned: true, renamable: canRenameOtherLodge(owned, lodge), ratesFromFees: lodge.ratesFromFees, ...extra }
    : { ...rest, owned: false, renamable: false, ...extra };
}

// ── Amenities ──────────────────────────────────────────────────────────────

/** The rows to store for an amenity list (names already validated unique). */
export function otherLodgeAmenityRows(
  list: ReadonlyArray<OtherLodgeAmenityInput>,
): OtherLodgeAmenity[] {
  return list.map((a) => ({
    name: a.name.trim(),
    description: normalizeOtherLodgeText(a.description),
  }));
}

/** True when two amenity lists are not the same set of (name, description). */
export function otherLodgeAmenitiesDiffer(
  existing: ReadonlyArray<OtherLodgeAmenity>,
  incoming: ReadonlyArray<OtherLodgeAmenityInput>,
): boolean {
  const rows = otherLodgeAmenityRows(incoming);
  if (existing.length !== rows.length) return true;
  const current = new Map(existing.map((a) => [a.name, a.description] as const));
  return rows.some((row) => !current.has(row.name) || current.get(row.name) !== row.description);
}

/**
 * Make a lodge's stored amenities equal `incoming`, inside the caller's
 * transaction so the lodge row and its amenities change together or not at
 * all. Rows whose name is not in the new set are deleted; every other row is
 * upserted on the (otherLodgeId, name) unique key.
 *
 * ORDER MATTERS, AND THE CALLER OWNS IT: write the LODGE ROW FIRST, then call
 * this. The admin Upload/Download buttons and the nightly cron share no advisory
 * lock, so two writers can replace one lodge's amenities at once; at READ
 * COMMITTED their deleteMany/upserts interleave and the loser can leave a stale
 * row behind. The lodge-row update takes that row's lock for the rest of the
 * transaction, so a second writer blocks on it until the first commits and then
 * sees the finished set — the row write is the lock. The caller also owes the
 * row's `updatedAt` move: an amenity-only change touches no column on the lodge
 * row, and the upload watermark is keyed on that column.
 */
export async function replaceOtherLodgeAmenities(
  tx: Prisma.TransactionClient,
  otherLodgeId: string,
  incoming: ReadonlyArray<OtherLodgeAmenityInput>,
): Promise<void> {
  const rows = otherLodgeAmenityRows(incoming);
  await tx.amenity.deleteMany({
    where: { otherLodgeId, name: { notIn: rows.map((r) => r.name) } },
  });
  for (const row of rows) {
    await tx.amenity.upsert({
      where: { otherLodgeId_name: { otherLodgeId, name: row.name } },
      create: { otherLodgeId, ...row },
      update: { description: row.description },
    });
  }
}
