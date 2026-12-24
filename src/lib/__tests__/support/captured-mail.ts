import { vi } from "vitest";

/** One message the app handed to the mail server. */
export interface CapturedEmail {
  to: string;
  subject: string;
  html: string;
}

/**
 * An installation cleared to send, whose mail server is `sent`: for a
 * PostgreSQL suite that must see an email go out, where the disposable
 * database declares no environment role and every send is withheld. Spies, not
 * module mocks, because the race harness runs every suite in one process.
 *
 * `failNext()` makes the server refuse the next message. `restore()` waits for
 * the sends still running first, so a door's un-awaited email cannot land in a
 * later test.
 */
export async function captureMail() {
  const [core, gate, policy, internal] = await Promise.all([
    import("@/lib/email/core"),
    import("@/lib/email/environment-gate"),
    import("@/lib/environment-delivery-policy"),
    import("@/lib/email/internal"),
  ]);
  const sent: CapturedEmail[] = [];
  const running: Promise<unknown>[] = [];
  let failures = 0;
  const sendMail = async ({ to, subject, html }: CapturedEmail) => {
    if (failures > 0) {
      failures -= 1;
      throw new Error("captured-mail: the mail server refused the message");
    }
    sent.push({ to, subject, html });
    return { messageId: `captured-${sent.length}` };
  };
  const send = core.sendEmail;
  const spies = [
    vi.spyOn(core, "sendEmail").mockImplementation(((options: Parameters<typeof send>[0]) => {
      const sending = send(options);
      running.push(sending);
      return sending;
    }) as never),
    vi.spyOn(gate, "resolveEmailEnvironmentGate").mockResolvedValue({ decision: "send", clearance: {} } as never),
    vi.spyOn(policy, "resolveDeliveryPolicy").mockResolvedValue({ kind: "allow", grounds: "production", clearance: {} } as never),
    vi.spyOn(internal, "getEmailTransporter").mockResolvedValue({ transporter: { sendMail }, modeLabel: "captured", mailService: null } as never),
  ];
  return {
    sent,
    failNext: () => {
      failures += 1;
    },
    restore: async () => {
      while (running.length > 0) await Promise.allSettled(running.splice(0));
      for (const spy of spies) spy.mockRestore();
    },
  };
}
