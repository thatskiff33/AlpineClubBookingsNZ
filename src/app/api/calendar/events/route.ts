import { NextRequest, NextResponse } from "next/server";
import { refuseWhilePreviewing } from "@/lib/admin-preview-refusal";
import { requireActiveSession } from "@/lib/session-guards";
import { prisma } from "@/lib/prisma";
import { parseJsonRequestBody } from "@/lib/api-json";
import { logAudit } from "@/lib/audit";
import {
  canEditCalendarEvents,
  canManageCalendarEvents,
  canViewCalendarEvents,
} from "@/lib/calendar-access";
import { createCalendarEvent } from "@/lib/calendar-service";
import {
  calendarEventInputSchema,
  CALENDAR_EVENT_LIST_DEFAULT_DAYS_AHEAD,
  CALENDAR_EVENT_LIST_DEFAULT_DAYS_BACK,
  calendarEventListQuerySchema,
  resolveCalendarEventDates,
  serializeCalendarEvent,
  whereVisibleCalendarEvent,
} from "@/lib/calendar-events";
import { loadEffectiveModuleFlags } from "@/lib/module-settings";
import { CALENDAR_EVENTS_CONNECTION_SHAPE } from "@/lib/connection-shapes-lodge-life";
import { ADMIN_CALENDAR_EVENT_CREATED_CONNECTION_SHAPE } from "@/lib/connection-shapes/lodge-calendar";
import { arrivesAsMcpConnection, connectionJson } from "@/lib/mcp-connection-request";

// Widest window a single list request may span, guarding against an unbounded
// scan if a client sends a silly range. A month view needs ~6 weeks; a year of
// slack is plenty.
const MAX_RANGE_MS = 400 * 24 * 60 * 60 * 1000;

function parseRangeParam(value: string | undefined): Date | null {
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * List calendar events. Readable by any active member (the calendar is
 * club-wide, read-only for ordinary members) EXCEPT organisation accounts, who
 * are excluded from the calendar entirely (#2241, canViewCalendarEvents).
 * Accepts `from` / `to` ISO bounds (the visible month's grid range); defaults to
 * a broad window around now when omitted. Also returns `canManage` so the client
 * renders edit controls only for committee members and lodge-edit admins.
 *
 * Also the AI app action `list_club_events` (ALP-796): a connection is sent
 * the events without `canManage` or the series bookkeeping, and sees the same
 * events a member does (the organisation check reads the real account).
 */
export async function GET(req: NextRequest) {
  const guard = await requireActiveSession();
  if (!guard.ok) return guard.response;

  // 404 rather than 403, matching what the whole prefix answers when the
  // eventsCalendar module is off: for an organisation account the calendar does
  // not exist, and the two states stay indistinguishable.
  if (!canViewCalendarEvents(guard.session.user)) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  const url = new URL(req.url);
  const query = calendarEventListQuerySchema.parse({
    from: url.searchParams.get("from") ?? undefined,
    to: url.searchParams.get("to") ?? undefined,
  });
  const now = Date.now();
  const from =
    parseRangeParam(query.from) ??
    new Date(now - CALENDAR_EVENT_LIST_DEFAULT_DAYS_BACK * 24 * 60 * 60 * 1000);
  let to =
    parseRangeParam(query.to) ??
    new Date(now + CALENDAR_EVENT_LIST_DEFAULT_DAYS_AHEAD * 24 * 60 * 60 * 1000);
  if (to.getTime() - from.getTime() > MAX_RANGE_MS) {
    to = new Date(from.getTime() + MAX_RANGE_MS);
  }

  // #5148: a work party's entries show only to a member, while the Work
  // parties module is on and that work party is open (`whereVisibleCalendarEvent`).
  const modules = await loadEffectiveModuleFlags();
  const [events, canManage] = await Promise.all([
    prisma.calendarEvent.findMany({
      // An event overlaps the window when it starts before the window ends and
      // (for timed events) ends after the window starts. All-day / open-ended
      // events (endsAt null) are matched on their start alone.
      where: whereVisibleCalendarEvent(
        {
          startsAt: { lte: to },
          OR: [{ endsAt: null }, { endsAt: { gte: from } }],
        },
        { modules, viewer: guard.session.user },
      ),
      orderBy: { startsAt: "asc" },
      include: { series: true },
      // Belt-and-braces row cap alongside the 400-day window: even a dense
      // calendar renders far fewer than this, so it only bounds a pathological
      // result set (e.g. a runaway recurrence) rather than truncating real use.
      take: 2000,
    }),
    // A connection never edits the calendar, and is not told it could.
    arrivesAsMcpConnection(req) ? false : canManageCalendarEvents(guard.session.user),
  ]);

  return connectionJson(
    req,
    { events: events.map(serializeCalendarEvent), canManage },
    CALENDAR_EVENTS_CONNECTION_SHAPE,
  );
}

/**
 * Create a calendar event. Restricted to committee members and lodge-edit
 * admins (see canManageCalendarEvents). A meeting event is assigned an
 * unguessable MiroTalk room slug server-side so the join link cannot be
 * predicted from the title or id.
 *
 * Also the officer AI app action `create_calendar_event` (ALP-722), offered
 * only to Lodge Operations edit. A connection creates on that admin leg alone
 * (`canEditCalendarEvents`): a committee seat is officer reach read from a
 * record, which a connection never carries (INV-MCP-006).
 */
export async function POST(req: NextRequest) {
  const guard = await requireActiveSession();
  if (!guard.ok) return guard.response;
  const previewRefusal = await refuseWhilePreviewing(guard.session.user.id);
  if (previewRefusal) return previewRefusal;

  const mayCreate = arrivesAsMcpConnection(req)
    ? canEditCalendarEvents(guard.session.user)
    : await canManageCalendarEvents(guard.session.user);
  if (!mayCreate) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const json = await parseJsonRequestBody(req);
  if (!json.ok) return json.response;

  const parsed = calendarEventInputSchema.safeParse(json.body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Validation failed", details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const dates = resolveCalendarEventDates(parsed.data);
  if ("error" in dates) {
    return NextResponse.json({ error: dates.error }, { status: 400 });
  }

  const recurrence = parsed.data.recurrence ?? null;
  if (recurrence) {
    if (recurrence.endMode === "until" && !recurrence.until) {
      return NextResponse.json(
        { error: "An end date is required for a recurrence that ends on a date." },
        { status: 400 },
      );
    }
    if (recurrence.endMode === "count" && !recurrence.count) {
      return NextResponse.json(
        { error: "A number of occurrences is required for this recurrence." },
        { status: 400 },
      );
    }
  }

  // Optional client-supplied dedup token (e.g. a form submit uuid). Validated
  // loosely: a short string, or ignored. A duplicate replay returns the event
  // the first call created instead of inserting another (see createCalendarEvent).
  const rawKey = (json.body as { idempotencyKey?: unknown })?.idempotencyKey;
  if (rawKey !== undefined && (typeof rawKey !== "string" || rawKey.length > 100)) {
    return NextResponse.json(
      { error: "idempotencyKey must be a string of at most 100 characters." },
      { status: 400 },
    );
  }
  const idempotencyKey =
    typeof rawKey === "string" && rawKey.length > 0 ? rawKey : null;

  const event = await createCalendarEvent(
    {
      title: parsed.data.title,
      location: parsed.data.location?.trim() || null,
      details: parsed.data.details?.trim() || null,
      allDay: parsed.data.allDay,
      isMeeting: parsed.data.isMeeting,
      startsAt: dates.startsAt,
      endsAt: dates.endsAt,
      recurrence,
    },
    guard.session.user.id,
    idempotencyKey,
  );

  logAudit({
    action: "calendar.event.create",
    memberId: guard.session.user.id,
    targetId: event.id,
    entityType: "CalendarEvent",
    category: "admin",
    outcome: "success",
    summary: recurrence ? "Recurring calendar event created" : "Calendar event created",
    details: `Created calendar event: ${event.title}`,
    metadata: {
      title: event.title,
      startsAt: event.startsAt.toISOString(),
      allDay: event.allDay,
      isMeeting: event.isMeeting,
      recurring: Boolean(recurrence),
      frequency: recurrence?.frequency ?? null,
    },
  });

  return connectionJson(
    req,
    { event: serializeCalendarEvent(event) },
    ADMIN_CALENDAR_EVENT_CREATED_CONNECTION_SHAPE,
    { status: 201 },
  );
}
