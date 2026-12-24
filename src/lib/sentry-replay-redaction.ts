import * as Sentry from "@sentry/nextjs";
import { redactAddressSecrets } from "@/lib/redact-sensitive-json";

/**
 * Sentry Replay with every token blanked out of every address, before a
 * recording event is stored and before a replay is sent (`INV-AUTH-017`).
 *
 * `@sentry/replay` 11.27.0 stores an address in three places, and each needs its
 * own hook. `sentry-replay-redaction.test.ts` runs the installed SDK, so an
 * upgrade that moves one fails there.
 *
 * 1. Its own events: navigations, page loads, requests and clicks.
 *    `beforeAddRecordingEvent` sees these and nothing else.
 * 2. The recorder's events (rrweb): the page's address at each snapshot, and
 *    every link in the page. `REDACTION_PLUGIN` sees these.
 * 3. The replay's summary: the addresses visited and, from other integrations,
 *    the current address and referrer. An event processor sees it; `beforeSend`
 *    does not.
 */

/** An rrweb plugin. `eventProcessor` gets each event before anything stores it. */
interface RecorderPlugin {
  name: string;
  options: object;
  eventProcessor: <T>(event: T) => T;
}

const REDACTION_PLUGIN: RecorderPlugin = {
  name: "address-redaction",
  options: {},
  eventProcessor: redactAddressesDeep,
};

/**
 * `value` with `redactAddressSecrets` run on every string in it. What changed is
 * copied, never written in place: the recorder still uses the nodes it hands out.
 */
export function redactAddressesDeep<T>(value: T): T {
  if (typeof value === "string") return redactAddressSecrets(value) as T;
  if (value === null || typeof value !== "object") return value;
  let copy: Record<string, unknown> | undefined;
  for (const [key, item] of Object.entries(value)) {
    const redacted: unknown = redactAddressesDeep(item);
    if (redacted === item) continue;
    copy ??= (Array.isArray(value) ? [...value] : { ...value }) as Record<string, unknown>;
    copy[key] = redacted;
  }
  return (copy ?? value) as T;
}

/**
 * What the integration hands to rrweb's `record()`. Sentry offers no public way
 * to add a plugin, so this reads a field its types call private.
 */
function recorderOptions(replay: object | undefined): { plugins?: RecorderPlugin[] } | undefined {
  return (replay as { _recordingOptions?: { plugins?: RecorderPlugin[] } } | undefined)?._recordingOptions;
}

/** Starts Replay, creating it the first time. Without the recorder hook it stays off. */
export function startRedactedReplay(): void {
  if (!Sentry.getReplay()) {
    const replay = Sentry.replayIntegration({
      maskAllText: true,
      blockAllMedia: true,
      beforeAddRecordingEvent: redactAddressesDeep,
    });
    const options = recorderOptions(replay);
    if (options) options.plugins = [REDACTION_PLUGIN];
    Sentry.addEventProcessor((event) => {
      // Matched by name: Sentry's event type does not list a replay's.
      if ((event.type as string | undefined) !== "replay_event") return event;
      // The SDK's own working state, live objects included. It is never sent.
      const { sdkProcessingMetadata, ...sent } = event;
      return { ...redactAddressesDeep(sent), sdkProcessingMetadata };
    });
    // Creating it records nothing: both automatic sample rates are zero.
    Sentry.addIntegration(replay);
  }
  const replay = Sentry.getReplay();
  if (recorderOptions(replay)?.plugins?.includes(REDACTION_PLUGIN)) replay?.start();
}
