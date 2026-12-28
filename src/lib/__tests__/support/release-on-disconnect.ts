/**
 * ALP-1096: A CLIENT A SUITE BUILDS FOR ITSELF IS LET GO WHEN IT DISCONNECTS.
 *
 * `concurrency-lock-races.realdb.test.ts` once imported about 180 suites into one
 * process, and each suite kept its second connection in a module-level variable
 * that outlives it. A `PrismaClient` costs about 33 MB for as long as anything
 * refers to it, and `$disconnect()` closes its connection without giving that
 * back, so the harness grew by every client any finished suite had ever built,
 * to about 3.9 GB.
 *
 * Wrap the client where it is built. The variable then holds this wrapper, and
 * the wrapper drops the client once `$disconnect()` has settled. Using it after
 * that throws, because Prisma would quietly reconnect a client the suite had
 * finished with; disconnecting it again does nothing, as with a bare client.
 *
 * Not for the app's own client (`@/lib/prisma`): the suites share that one, and
 * a suite reconnects it after another has disconnected it.
 */
export function releaseOnDisconnect<Client extends { $disconnect(): Promise<void> }>(client: Client): Client {
  let held: Client | undefined = client;
  const live = (): Client => {
    if (!held) throw new Error("ALP-1096: this suite's own Prisma client was used after its $disconnect()");
    return held;
  };
  const disconnect = async () => {
    await held?.$disconnect();
    held = undefined;
  };
  return new Proxy({} as Client, {
    get: (_, property) => (property === "$disconnect" ? disconnect : Reflect.get(live(), property)),
    set: (_, property, value) => Reflect.set(live(), property, value),
    has: (_, property) => Reflect.has(live(), property),
  });
}
