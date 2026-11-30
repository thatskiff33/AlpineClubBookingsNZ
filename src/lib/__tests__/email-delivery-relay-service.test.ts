import { describe, expect, it } from "vitest";

import { resolveEmailDeliveryConfigFromEnv } from "@/lib/email-delivery";

// #5520: `EMAIL_RELAY_SERVICE` names the mail service behind an SMTP relay, so
// the app reads the id it gives each email and accepts its bounce reports. It
// is a declaration, never inferred from the host, and a bad value never stops
// the club's email.
const RELAY = {
  USE_SMTP_RELAY: "true",
  EMAIL_FROM: "club@example.test",
  EMAIL_SERVER_HOST: "mail.smtp2go.com",
  EMAIL_SERVER_PORT: "2525",
  EMAIL_SERVER_USER: "relay-user",
  EMAIL_SERVER_PASSWORD: "relay-pass",
};

describe("the relay's declared mail service (#5520)", () => {
  it("MUTATION: reads the declared service, in any letter case", () => {
    const config = resolveEmailDeliveryConfigFromEnv({ ...RELAY, EMAIL_RELAY_SERVICE: " SMTP2GO " });
    expect(config).toMatchObject({ ok: true, relayService: "smtp2go", warnings: [] });
  });

  it("MUTATION: never infers the service from the host name", () => {
    expect(resolveEmailDeliveryConfigFromEnv(RELAY).relayService).toBeNull();
  });

  it("MUTATION: an unknown service is a warning, and email still sends", () => {
    const config = resolveEmailDeliveryConfigFromEnv({ ...RELAY, EMAIL_RELAY_SERVICE: "mailchimp" });
    expect(config.ok).toBe(true);
    expect(config.transportOptions).not.toBeNull();
    expect(config.relayService).toBeNull();
    expect(config.warnings.join(" ")).toContain("EMAIL_RELAY_SERVICE must be one of smtp2go, mailgun, postmark, sendgrid, resend");
  });

  it("MUTATION: is ignored, with a warning, unless the relay is the delivery mode", () => {
    const config = resolveEmailDeliveryConfigFromEnv({
      USE_AWS_SES: "true",
      EMAIL_FROM: "club@example.test",
      AWS_SES_ACCESS_KEY_ID: "key",
      AWS_SES_SECRET_ACCESS_KEY: "secret",
      SES_SNS_TOPIC_ARN: "arn:aws:sns:ap-southeast-2:000000000000:feedback",
      EMAIL_RELAY_SERVICE: "postmark",
    });
    expect(config.relayService).toBeNull();
    expect(config.warnings).toEqual(["EMAIL_RELAY_SERVICE is set but USE_SMTP_RELAY is not, so it is ignored."]);
  });
});
