import { describe, expect, it, vi } from "vitest";

// #5520: each relay service's adapter turns its reports into the one neutral
// event the rule acts on. Samples follow each service's documented fields,
// with no real addresses; where a service documents no example payload the
// sample says so. Pure: nothing here touches the database.
vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { MAIL_FEEDBACK_ADAPTERS } from "@/lib/email/mail-feedback/adapters";
import type { RelayMailService } from "@/lib/email/provider-message-id";

const NOW = new Date("2026-07-01T00:00:00.000Z");
const reportsOf = (service: RelayMailService, body: unknown, headers: Record<string, string> = {}) =>
  MAIL_FEEDBACK_ADAPTERS[service].reports({
    rawBody: typeof body === "string" ? body : JSON.stringify(body),
    headers: new Headers({ "content-type": "application/json", ...headers }),
    now: NOW,
  });

describe("the SMTP2GO adapter (#5520)", () => {
  // Every field in SMTP2GO's "Webhooks overview" parameter table for an email
  // event. The page gives the names and meanings and no example payload, so
  // the values are made up to fit them.
  const report = (overrides: Record<string, unknown> = {}) => ({
    event: "bounce",
    bounce: "hard",
    time: "2026-07-01T00:00:05Z",
    sendtime: "2026-07-01T00:00:00Z",
    sender: "bookings@club.example.test",
    from: "Club <bookings@club.example.test>",
    from_address: "bookings@club.example.test",
    from_name: "Club",
    rcpt: "member@example.test",
    recipients: ["member@example.test"],
    auth: "club-smtp-user",
    host: "mx.example.test",
    message: "550 mailbox unavailable",
    context: "RCPT TO",
    email_id: "1TTTHD-0001Su-V0",
    // "The unique id for the webhook": the same on every report here, as it
    // would be if it named the club's webhook rather than the report.
    id: "club-webhook-7",
    "message-id": "<sent-1@club.example.test>",
    subject: "Your booking",
    ...overrides,
  });
  const keyOf = (body: unknown, headers?: Record<string, string>) => reportsOf("smtp2go", body, headers)?.[0]?.eventId;

  it("MUTATION: a hard bounce is a permanent bounce, with every id the rule can match", () => {
    const [bounce] = reportsOf("smtp2go", report()) ?? [];
    expect(bounce?.eventId).toMatch(/^report-sha256:[0-9a-f]{64}$/);
    expect(bounce).toEqual({
      eventId: bounce?.eventId,
      logType: "permanent-bounce",
      event: {
        service: "smtp2go",
        kind: "permanent-bounce",
        recipients: ["member@example.test"],
        providerMessageId: "1TTTHD-0001Su-V0",
        sentMessageIds: ["<sent-1@club.example.test>"],
        reportId: bounce?.eventId,
        providerDetail: { bounceType: "hard", bounceSubType: null, complaintFeedbackType: null },
      },
    });
  });

  it("MUTATION: a soft bounce is a temporary bounce", () => {
    expect(reportsOf("smtp2go", report({ bounce: "soft" }))?.[0]?.event).toMatchObject({ kind: "temporary-bounce" });
  });

  it("MUTATION: a spam report is a complaint with no type given", () => {
    expect(reportsOf("smtp2go", report({ event: "spam", bounce: undefined, email_id: "1A-2B-3C" }))?.[0]?.event).toMatchObject({
      kind: "complaint",
      complaintType: "not-given",
      providerMessageId: "1A-2B-3C",
    });
  });

  it("reads the form-encoded output type too", () => {
    const form = new URLSearchParams({
      event: "bounce",
      bounce: "hard",
      rcpt: "member@example.test",
      email_id: "1TTTHD-0001Su-V0",
      time: "2026-07-01T00:00:05Z",
      id: "club-webhook-7",
    }).toString();
    const [bounce] = reportsOf("smtp2go", form, { "content-type": "application/x-www-form-urlencoded" }) ?? [];
    expect(bounce?.event).toMatchObject({ kind: "permanent-bounce", recipients: ["member@example.test"] });
    // The same report as JSON is the same report.
    expect(bounce?.eventId).toBe(keyOf(report()));
  });

  it.each([["delivered"], ["processed"], ["open"], ["unsubscribe"], ["reject"]])("MUTATION: a %s event changes nothing", (event) => {
    expect(reportsOf("smtp2go", report({ event, bounce: undefined }))?.[0]).toMatchObject({ logType: "ignored", event: null });
  });

  it("MUTATION: a redelivery of one report is the same report", () => {
    expect(keyOf(report())).toBe(keyOf(report()));
    // Nothing else in the body decides it: not the webhook's id, not the error text.
    expect(keyOf(report({ id: "another-webhook", message: "550 no such user", subject: "Changed" }))).toBe(keyOf(report()));
  });

  it.each([
    ["another email", { email_id: "1TTTHE-0002Ab-V1" }],
    ["another recipient", { rcpt: "other@example.test", recipients: ["other@example.test"] }],
    ["another event", { event: "spam", bounce: undefined }],
    ["another time", { time: "2026-07-01T06:00:00Z" }],
  ])("MUTATION: %s is a different report although the webhook's id is the same", (_label, overrides) => {
    expect(keyOf(report(overrides))).not.toBe(keyOf(report()));
  });

  it("keeps no address in the report's id", () => {
    expect(keyOf(report())).not.toContain("member@example.test");
  });

  it("MUTATION: acts on the address the report is about, not on everyone the email went to", () => {
    const everyone = ["member@example.test", "partner@example.test"];
    expect(reportsOf("smtp2go", report({ rcpt: "partner@example.test", recipients: everyone }))?.[0]?.event).toMatchObject({
      recipients: ["partner@example.test"],
    });
    // With no `rcpt`, a single address is the one; several say nothing about who bounced.
    expect(reportsOf("smtp2go", report({ rcpt: undefined }))?.[0]?.event).toMatchObject({ recipients: ["member@example.test"] });
    expect(reportsOf("smtp2go", report({ rcpt: undefined, recipients: everyone }))?.[0]?.event).toBeNull();
  });

  it("dedups a report with no email id or time on its body", () => {
    const [first] = reportsOf("smtp2go", { event: "spam", rcpt: "member@example.test", id: "club-webhook-7" }) ?? [];
    const [again] = reportsOf("smtp2go", { event: "spam", rcpt: "member@example.test", id: "club-webhook-7" }) ?? [];
    expect(first?.eventId).toMatch(/^body-sha256:[0-9a-f]{64}$/);
    expect(again?.eventId).toBe(first?.eventId);
    expect(keyOf(report({ time: undefined }))).toMatch(/^body-sha256:/);
  });

  it("refuses a body that is not an SMTP2GO report", () => {
    expect(reportsOf("smtp2go", "[1,2]")).toBeNull();
    expect(reportsOf("smtp2go", { rcpt: "member@example.test" })).toBeNull();
  });
});

describe("the Mailgun adapter (#5520)", () => {
  const signature = { timestamp: "1782864000", token: "t".repeat(50), signature: "0".repeat(64) };
  // A `failed` event with the fields of Mailgun's own SDK event type
  // (`events.Failed` and its `DeliveryStatus`) and the `reason` and `severity`
  // values that type lists. The values are made up to fit them.
  const failed = (
    severity: string,
    deliveryStatus: Record<string, unknown> = {},
    reason = "bounce",
  ) => ({
    signature,
    "event-data": {
      event: "failed",
      id: "2kFItcrLQuKTdp-Ia2Xr7w",
      timestamp: 1782864000.123,
      severity,
      reason,
      recipient: "member@example.test",
      "recipient-domain": "example.test",
      envelope: { sender: "bookings@club.example.test", transport: "smtp", targets: "member@example.test" },
      message: {
        headers: {
          "message-id": "20260701000000.abc@club.example.test",
          to: "member@example.test",
          from: "Club <bookings@club.example.test>",
          subject: "Your booking",
        },
        attachments: [],
        size: 1024,
      },
      flags: { "is-authenticated": true, "is-system-test": false, "is-test-mode": false },
      "delivery-status": {
        code: 550,
        "attempt-no": 1,
        description: "",
        message: "5.1.1 The email account that you tried to reach does not exist.",
        "session-seconds": 0.4,
        "enhanced-code": "5.1.1",
        "mx-host": "mx.example.test",
        tls: true,
        "certificate-verified": true,
        utf8: true,
        ...deliveryStatus,
      },
      tags: [],
      campaigns: [],
      "user-variables": {},
    },
  });
  const eventOf = (body: unknown) => reportsOf("mailgun", body)?.[0]?.event;

  it("MUTATION: a permanent failure is a permanent bounce, named by its Message-ID", () => {
    expect(reportsOf("mailgun", failed("permanent"))).toEqual([
      {
        eventId: "2kFItcrLQuKTdp-Ia2Xr7w",
        signatureId: `token:${"t".repeat(50)}`,
        logType: "permanent-bounce",
        event: {
          service: "mailgun",
          kind: "permanent-bounce",
          recipients: ["member@example.test"],
          providerMessageId: "20260701000000.abc@club.example.test",
          sentMessageIds: ["20260701000000.abc@club.example.test"],
          reportId: "2kFItcrLQuKTdp-Ia2Xr7w",
          providerDetail: { bounceType: "permanent", bounceSubType: "bounce", complaintFeedbackType: null },
        },
      },
    ]);
  });

  it("MUTATION: only the receiving server refusing the address is a permanent bounce", () => {
    expect(eventOf(failed("permanent", { "bounce-type": "hard" }))).toMatchObject({ kind: "permanent-bounce" });
    // Mailgun's soft bounce (a full mailbox, say) is permanent to Mailgun and temporary here.
    expect(eventOf(failed("permanent", { code: 552, "bounce-type": "soft" }))).toMatchObject({ kind: "temporary-bounce" });
  });

  it("MUTATION: a message Mailgun gave up on after its retry window is a temporary bounce", () => {
    const tooOld = failed("permanent", { code: 602, message: "Too old", "attempt-no": 31 }, "old");
    expect(reportsOf("mailgun", tooOld)?.[0]).toMatchObject({
      logType: "temporary-bounce",
      event: {
        kind: "temporary-bounce",
        recipients: ["member@example.test"],
        providerDetail: { bounceType: "permanent", bounceSubType: "old" },
      },
    });
  });

  it.each([["generic"], ["unknown"], ["greylisted"], ["blacklisted"], ["hardfail"]])(
    "MUTATION: a permanent failure for another reason (%s) is a temporary bounce",
    (reason) => {
      expect(eventOf(failed("permanent", {}, reason))).toMatchObject({ kind: "temporary-bounce" });
    },
  );

  it.each([["permanent"], ["temporary"]])("MUTATION: the receiving service blocking the sender (espblock, %s) changes nothing", (severity) => {
    expect(reportsOf("mailgun", failed(severity, { code: 554 }, "espblock"))?.[0]).toMatchObject({ logType: "ignored", event: null });
  });

  it("MUTATION: a temporary failure Mailgun will retry changes nothing", () => {
    expect(reportsOf("mailgun", failed("temporary", { code: 421, "retry-seconds": 600 }, "generic"))?.[0]).toMatchObject({
      logType: "ignored",
      event: null,
    });
  });

  it("MUTATION: a temporary failure with no retry left is a temporary bounce", () => {
    expect(eventOf(failed("temporary", { code: 421 }, "generic"))).toMatchObject({ kind: "temporary-bounce" });
  });

  it.each([["suppress-bounce"], ["suppress-unsubscribe"], ["suppress-complaint"]])(
    "MUTATION: Mailgun declining to send (%s) changes nothing",
    (reason) => {
      expect(eventOf(failed("permanent", { code: 605, message: "Not delivering to previously bounced address" }, reason))).toBeNull();
    },
  );

  it("refuses a report with no signed token", () => {
    expect(reportsOf("mailgun", { ...failed("permanent"), signature: {} })).toBeNull();
  });

  it("MUTATION: a complaint is a complaint", () => {
    expect(
      reportsOf("mailgun", { signature, "event-data": { event: "complained", id: "c-1", recipient: "member@example.test" } })?.[0]?.event,
    ).toMatchObject({ kind: "complaint", complaintType: "not-given", reportId: "c-1" });
  });

  it("a delivered event changes nothing, and a body with no event id is refused", () => {
    expect(reportsOf("mailgun", { signature, "event-data": { event: "delivered", id: "d-1", recipient: "m@example.test" } })?.[0]?.event).toBeNull();
    expect(reportsOf("mailgun", { signature, "event-data": { event: "failed" } })).toBeNull();
  });
});

describe("the Postmark adapter (#5520)", () => {
  const record = (overrides: Record<string, unknown>) => ({
    RecordType: "Bounce",
    MessageStream: "outbound",
    ID: 692560173,
    Type: "HardBounce",
    TypeCode: 1,
    MessageID: "883953f4-6105-42a2-a16a-77a8eac79483",
    Metadata: { "club-email-id": "0b6f2f8e-2a4c-4b47-9f3e-1d2c3b4a5f60" },
    Email: "member@example.test",
    BouncedAt: "2026-07-01T00:00:00Z",
    ...overrides,
  });

  it("MUTATION: a hard bounce is a permanent bounce, named by the app's own tag", () => {
    expect(reportsOf("postmark", record({}))).toEqual([
      {
        eventId: "Bounce:692560173",
        logType: "permanent-bounce",
        event: {
          service: "postmark",
          kind: "permanent-bounce",
          recipients: ["member@example.test"],
          providerMessageId: "0b6f2f8e-2a4c-4b47-9f3e-1d2c3b4a5f60",
          sentMessageIds: [],
          reportId: "692560173",
          providerDetail: { bounceType: "HardBounce", bounceSubType: null, complaintFeedbackType: null },
        },
      },
    ]);
  });

  it.each([
    ["SoftBounce", 4096],
    ["DnsError", 256],
    ["Blocked", 100006],
  ])("MUTATION: a %s is a temporary bounce", (Type, TypeCode) => {
    expect(reportsOf("postmark", record({ Type, TypeCode }))?.[0]?.event).toMatchObject({ kind: "temporary-bounce" });
  });

  it("MUTATION: a BadEmailAddress is a permanent bounce", () => {
    expect(reportsOf("postmark", record({ Type: "BadEmailAddress", TypeCode: 100000 }))?.[0]?.event).toMatchObject({
      kind: "permanent-bounce",
    });
  });

  it.each([
    ["Transient", 2],
    ["AutoResponder", 64],
    ["Unsubscribe", 16],
    ["SMTPApiError", 100007],
  ])("MUTATION: a %s changes nothing", (Type, TypeCode) => {
    expect(reportsOf("postmark", record({ Type, TypeCode }))?.[0]).toMatchObject({ logType: "ignored", event: null });
  });

  it("MUTATION: a spam complaint is a complaint", () => {
    expect(
      reportsOf("postmark", record({ RecordType: "SpamComplaint", ID: 692560174, Type: "SpamComplaint", TypeCode: 100001 }))?.[0],
    ).toMatchObject({ eventId: "SpamComplaint:692560174", event: { kind: "complaint", complaintType: "not-given" } });
  });

  // Postmark's Delivery, Open and Click records carry `MessageID` and no `ID`
  // (Postmark, "Delivery webhook"): refusing one would have Postmark retry it.
  it("MUTATION: a delivery record, which has no record id, changes nothing and is not refused", () => {
    const delivery = {
      RecordType: "Delivery",
      MessageStream: "outbound",
      ServerID: 23,
      MessageID: "00000000-0000-0000-0000-000000000000",
      Recipient: "member@example.test",
      DeliveredAt: "2026-07-01T00:00:05Z",
    };

    expect(reportsOf("postmark", delivery)).toEqual([
      { eventId: expect.stringMatching(/^body-sha256:[0-9a-f]{64}$/), logType: "ignored", event: null },
    ]);
  });

  it.each(["Bounce", "SpamComplaint"])("a %s with no record id is refused", (RecordType) => {
    expect(reportsOf("postmark", { RecordType, Email: "member@example.test", TypeCode: 1 })).toBeNull();
  });
});

describe("the SendGrid adapter (#5520)", () => {
  const event = (overrides: Record<string, unknown>) => ({
    email: "member@example.test",
    timestamp: 1513299569,
    "smtp-id": "<sent-1@club.example.test>",
    event: "bounce",
    type: "bounce",
    bounce_classification: "Invalid Address",
    sg_event_id: "6g4ZI7SA-xmRDv57GoPIPw==",
    sg_message_id: "Yo60h6C5ScGPeP5fUWU3K.filterdrecv-5bb6c5c6b5-abcde-1-5F0B3C2A-1.0",
    reason: "500 unknown recipient",
    status: "5.0.0",
    ...overrides,
  });

  it("MUTATION: a bounce is a permanent bounce, named by the id SendGrid's reply carried", () => {
    expect(reportsOf("sendgrid", [event({})])).toEqual([
      {
        eventId: "6g4ZI7SA-xmRDv57GoPIPw==",
        logType: "permanent-bounce",
        event: {
          service: "sendgrid",
          kind: "permanent-bounce",
          recipients: ["member@example.test"],
          providerMessageId: "Yo60h6C5ScGPeP5fUWU3K",
          sentMessageIds: ["<sent-1@club.example.test>"],
          reportId: "6g4ZI7SA-xmRDv57GoPIPw==",
          providerDetail: { bounceType: "bounce", bounceSubType: "Invalid Address", complaintFeedbackType: null },
        },
      },
    ]);
  });

  it.each([["blocked"], [undefined]])("MUTATION: a bounce of type %s is a temporary bounce", (type) => {
    expect(reportsOf("sendgrid", [event({ type })])?.[0]?.event).toMatchObject({ kind: "temporary-bounce" });
  });

  it("MUTATION: skips an entry it cannot deduplicate rather than refusing the batch", () => {
    expect(reportsOf("sendgrid", [event({ sg_event_id: undefined }), "junk", event({ sg_event_id: "ok-1" })])?.map((r) => r.eventId)).toEqual([
      "ok-1",
    ]);
  });

  it("MUTATION: reads every event in a batch, a spam report as a complaint and a deferral as nothing", () => {
    const reports = reportsOf("sendgrid", [
      event({ event: "spamreport", type: undefined, sg_event_id: "s-1" }),
      event({ event: "deferred", type: undefined, sg_event_id: "d-1", attempt: "5" }),
      event({ event: "dropped", type: undefined, sg_event_id: "x-1" }),
    ]);
    expect(reports?.map((report) => [report.eventId, report.logType])).toEqual([
      ["s-1", "complaint"],
      ["d-1", "ignored"],
      ["x-1", "ignored"],
    ]);
  });

  it("refuses a body that is not a batch", () => {
    expect(reportsOf("sendgrid", event({}))).toBeNull();
  });
});

describe("the Resend adapter (#5520)", () => {
  const bounced = (type: string) => ({
    type: "email.bounced",
    created_at: "2026-07-01T00:00:00.000Z",
    data: {
      email_id: "56761188-7520-42D8-8898-FF6FC54CE618",
      message_id: "<sent-1@club.example.test>",
      from: "Club <club@example.test>",
      to: ["member@example.test"],
      subject: "Your booking",
      bounce: { message: "mailbox unavailable", subType: "General", type },
    },
  });
  const svix = { "svix-id": "msg_2Lh9KRb0pzN4LePd3XiAGcMZ0Rb" };

  it("MUTATION: a Permanent bounce is a permanent bounce, named by its Message-ID", () => {
    expect(reportsOf("resend", bounced("Permanent"), svix)).toEqual([
      {
        eventId: "msg_2Lh9KRb0pzN4LePd3XiAGcMZ0Rb",
        logType: "permanent-bounce",
        event: {
          service: "resend",
          kind: "permanent-bounce",
          recipients: ["member@example.test"],
          providerMessageId: "56761188-7520-42d8-8898-ff6fc54ce618",
          sentMessageIds: ["<sent-1@club.example.test>"],
          reportId: "msg_2Lh9KRb0pzN4LePd3XiAGcMZ0Rb",
          providerDetail: { bounceType: "Permanent", bounceSubType: "General", complaintFeedbackType: null },
        },
      },
    ]);
  });

  it.each([["Transient"], ["Undetermined"]])("MUTATION: a %s bounce is a temporary bounce", (type) => {
    expect(reportsOf("resend", bounced(type), svix)?.[0]?.event).toMatchObject({ kind: "temporary-bounce" });
  });

  it("MUTATION: a complaint is a complaint, and a delay changes nothing", () => {
    const data = { email_id: "e-1", to: ["member@example.test"] };
    expect(reportsOf("resend", { type: "email.complained", data }, svix)?.[0]?.event).toMatchObject({ kind: "complaint" });
    expect(reportsOf("resend", { type: "email.delivery_delayed", data }, svix)?.[0]).toMatchObject({ logType: "ignored", event: null });
  });

  it("MUTATION: Resend declining to send to an address on its own suppression list changes nothing", () => {
    // The `bounce` object of Resend's documented `email.bounced` example.
    const suppressed = bounced("Permanent");
    suppressed.data.bounce = {
      message:
        "The recipient's email address is on the suppression list because it has a recent history of producing hard bounces.",
      subType: "Suppressed",
      type: "Permanent",
    };
    expect(reportsOf("resend", suppressed, svix)?.[0]).toMatchObject({ logType: "ignored", event: null });
    const data = { email_id: "e-2", to: ["member@example.test"], suppressed: { type: "OnAccountSuppressionList", message: "Suppressed" } };
    expect(reportsOf("resend", { type: "email.suppressed", data }, svix)?.[0]).toMatchObject({ logType: "ignored", event: null });
  });

  it("refuses a report with no Svix id", () => {
    expect(reportsOf("resend", bounced("Permanent"))).toBeNull();
  });
});
