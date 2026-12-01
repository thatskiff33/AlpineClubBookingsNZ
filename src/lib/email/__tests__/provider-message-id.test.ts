import { describe, expect, it } from "vitest";

import {
  MAX_PROVIDER_MESSAGE_ID_LENGTH,
  mailServiceForDelivery,
  tagOutgoingEmail,
  type MailService,
} from "@/lib/email/provider-message-id";

const sentEmailIdsFromResult = (service: MailService | null, result: { messageId?: unknown; response?: unknown }) =>
  tagOutgoingEmail(service).sentIds(result);
const providerMessageIdFromSendResult = (service: MailService | null, result: { messageId?: unknown; response?: unknown }) =>
  sentEmailIdsFromResult(service, result).providerMessageId;

// #5469: which id the mail server gave an email, read from its reply to the
// send. SES answers `250 Ok <MessageID>` (AWS, "Amazon SES SMTP issues").
describe("the mail server's id for a sent email (#5469)", () => {
  it("MUTATION: SES mode, and a relay whose service is declared, are recognised mail services", () => {
    expect(mailServiceForDelivery("aws-ses", null)).toBe("aws-ses");
    expect(mailServiceForDelivery("smtp-relay", null)).toBeNull();
    expect(mailServiceForDelivery("smtp-relay", "smtp2go")).toBe("smtp2go");
    expect(mailServiceForDelivery("local-capture", "smtp2go")).toBeNull();
    expect(mailServiceForDelivery("invalid", "smtp2go")).toBeNull();
  });

  it("MUTATION: reads SES's id from its reply to an accepted message", () => {
    expect(
      providerMessageIdFromSendResult("aws-ses", { response: "250 Ok 0100018c5f2a3b4c-1a2b3c4d-5e6f-7a8b-9c0d-1e2f3a4b5c6d-000000\r\n" }),
    ).toBe("0100018c5f2a3b4c-1a2b3c4d-5e6f-7a8b-9c0d-1e2f3a4b5c6d-000000");
  });

  it.each([
    ["another server's reply shape", "250 2.0.0 Ok: queued as 4ABC123"],
    ["a refusal", "554 Message rejected: Email address is not verified."],
    ["a bare acceptance", "250 Ok"],
    ["an id with extra words", "250 Ok 0100-abc-000000 and more"],
    ["an id that is not hex groups", "250 Ok not-an-id"],
    ["an id with markup", "250 Ok 0100-abc<script>-000000"],
  ])("MUTATION: yields no id for %s from SES", (_label, response) => {
    expect(providerMessageIdFromSendResult("aws-ses", { response })).toBeNull();
  });

  it("MUTATION: stores the id lower-cased, as SES's notifications write it", () => {
    expect(providerMessageIdFromSendResult("aws-ses", { response: "250 Ok 0100ABC-DEF-000000" })).toBe("0100abc-def-000000");
  });

  it("MUTATION: stores nothing for an id longer than the cap, so the row's write cannot fail on it", () => {
    const longest = `0100-${"a".repeat(MAX_PROVIDER_MESSAGE_ID_LENGTH - 5)}`;
    expect(providerMessageIdFromSendResult("aws-ses", { response: `250 Ok ${longest}` })).toBe(longest);
    expect(providerMessageIdFromSendResult("aws-ses", { response: `250 Ok ${longest}a` })).toBeNull();
    expect(providerMessageIdFromSendResult("aws-ses", { response: `250 Ok 0100-${"a".repeat(100_000)}` })).toBeNull();
  });

  it("MUTATION: yields no id for a server the app does not recognise, whatever its reply", () => {
    expect(providerMessageIdFromSendResult(null, { response: "250 Ok 0100-abc-000000" })).toBeNull();
  });

  it("keeps the mail library's Message-ID beside the server's id", () => {
    expect(sentEmailIdsFromResult("aws-ses", { messageId: "<m@club.example.test>", response: "250 Ok 0100-a-000000" })).toEqual({
      messageId: "<m@club.example.test>",
      providerMessageId: "0100-a-000000",
    });
    expect(sentEmailIdsFromResult(null, { messageId: "" })).toEqual({ messageId: null, providerMessageId: null });
  });

  it("yields no id when the send result has no reply", () => {
    expect(providerMessageIdFromSendResult("aws-ses", {})).toBeNull();
    expect(providerMessageIdFromSendResult("aws-ses", { response: 250 })).toBeNull();
  });
});

// #5520: the relay services. SMTP2GO answers `250 OK id=<id>` (SMTP2GO,
// "Testing SMTP with Telnet"); SendGrid `250 Ok: queued as <id>` (Twilio
// SendGrid, "Getting started with the SMTP API"). Mailgun, Postmark and Resend
// document no id in their reply.
describe("the relay services' ids for a sent email (#5520)", () => {
  it("MUTATION: reads SMTP2GO's id from its reply, keeping its letter case", () => {
    expect(providerMessageIdFromSendResult("smtp2go", { response: "250 OK id=1TTTHD-0001Su-V0" })).toBe("1TTTHD-0001Su-V0");
  });

  it("MUTATION: reads SendGrid's id from its reply, keeping its letter case", () => {
    expect(providerMessageIdFromSendResult("sendgrid", { response: "250 Ok: queued as Yo60h6C5ScGPeP5fUWU3K" })).toBe(
      "Yo60h6C5ScGPeP5fUWU3K",
    );
  });

  it.each([
    ["smtp2go", "250 Ok 0100-abc-000000"],
    ["smtp2go", "250 OK id=<script>"],
    ["sendgrid", "250 OK id=1TTTHD-0001Su-V0"],
    ["sendgrid", "250 Ok: queued as two words"],
    ["mailgun", "250 Great success"],
    ["resend", "250 Ok: queued as abc"],
  ] as const)("MUTATION: %s stores no id from the reply %s", (service, response) => {
    expect(providerMessageIdFromSendResult(service, { response })).toBeNull();
  });

  it("MUTATION: tags each Postmark send with a fresh id of the app's own, which the row stores", () => {
    const first = tagOutgoingEmail("postmark");
    const second = tagOutgoingEmail("postmark");
    const firstTag = first.mailOptions.headers?.["X-PM-Metadata-club-email-id"];
    expect(firstTag).toMatch(/^[0-9a-f-]{36}$/);
    expect(firstTag!.length).toBeLessThanOrEqual(80); // Postmark's metadata value limit
    expect(second.mailOptions.headers?.["X-PM-Metadata-club-email-id"]).not.toBe(firstTag);
    expect(first.sentIds({ messageId: "<m@club.example.test>", response: "250 Ok" })).toEqual({
      messageId: "<m@club.example.test>",
      providerMessageId: firstTag,
    });
  });

  it.each([["aws-ses"], ["smtp2go"], ["mailgun"], ["sendgrid"], ["resend"], [null]] as const)(
    "adds no header for %s",
    (service) => {
      expect(tagOutgoingEmail(service).mailOptions).toEqual({});
    },
  );
});
