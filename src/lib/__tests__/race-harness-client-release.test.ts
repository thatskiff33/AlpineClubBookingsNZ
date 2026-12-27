/**
 * ALP-1096: a finished race-harness suite keeps no Prisma client alive.
 *
 * The first block pins `releaseOnDisconnect`. The census below it keeps the
 * harness's suites using it: one that builds a bare client holds about 33 MB of
 * the shared process for the rest of the run, and nothing else would say so
 * until the harness ran out of memory again.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

import { describe, expect, it, vi } from "vitest";

import { importedTestFiles } from "./helpers/imported-test-files";
import { releaseOnDisconnect } from "./support/release-on-disconnect";
import { TYPE_ARGUMENTS } from "./support/prisma-client-construction";
import { stripComments, stripCommentsAndStrings } from "./support/strip-comments";

const TESTS = "src/lib/__tests__";
const HARNESS = `${TESTS}/concurrency-lock-races.realdb.test.ts`;
const read = (file: string) => readFileSync(path.join(process.cwd(), file), "utf8");

class FakeClient {
  disconnects = 0;
  label = "first";
  whoAmI() {
    return this.label;
  }
  async $disconnect(): Promise<void> {
    this.disconnects += 1;
  }
}

describe("releaseOnDisconnect", () => {
  it("behaves as the client until it disconnects", () => {
    const client = new FakeClient();
    const wrapped = releaseOnDisconnect(client);
    wrapped.label = "second";
    expect(client.label).toBe("second");
    expect(wrapped.whoAmI()).toBe("second");
    expect("whoAmI" in wrapped).toBe(true);
  });

  it("disconnects the client once, then refuses to be used", async () => {
    const client = new FakeClient();
    const wrapped = releaseOnDisconnect(client);
    await wrapped.$disconnect();
    await wrapped.$disconnect();
    expect(client.disconnects).toBe(1);
    expect(() => wrapped.whoAmI()).toThrow("used after its $disconnect()");
  });

  it("keeps the client when disconnecting fails, so the suite can try again", async () => {
    const client = new FakeClient();
    const disconnect = vi.spyOn(client, "$disconnect").mockRejectedValueOnce(new Error("still busy"));
    const wrapped = releaseOnDisconnect(client);
    await expect(wrapped.$disconnect()).rejects.toThrow("still busy");
    expect(wrapped.whoAmI()).toBe("first");
    await wrapped.$disconnect();
    expect(disconnect).toHaveBeenCalledTimes(2);
  });

  // MUTATION (ALP-1096): without `held = undefined` the client is still there.
  it("lets the client be collected while the wrapper is still held", async () => {
    setFlagsFromString("--expose-gc");
    const collectGarbage = runInNewContext("gc") as () => void;
    const build = () => {
      const client = new FakeClient();
      return { wrapped: releaseOnDisconnect(client), seen: new WeakRef(client) };
    };
    const { wrapped, seen } = build();
    await wrapped.$disconnect();
    // A WeakRef keeps its target until the current job ends.
    await new Promise((resolve) => setImmediate(resolve));
    collectGarbage();
    expect(seen.deref()).toBeUndefined();
    expect(() => wrapped.label).toThrow();
  });
});

/**
 * What builds a Prisma client: `new …PrismaClient(`, or a `new` under any other
 * name handed a driver `adapter` (suites import the class as `Client` too). A
 * `pg` client takes no adapter, and is small, so it is not one of these.
 */
const BUILDS_CLIENT = String.raw`new\s+(?:[\w.]*PrismaClient\s*${TYPE_ARGUMENTS}\(|[\w.]+\s*${TYPE_ARGUMENTS}\(\s*\{\s*adapter\b)`;

/** Every client `source` builds, as [built, of which wrapped where it is built]. */
function clientsBuilt(source: string): [number, number] {
  const code = stripCommentsAndStrings(source);
  const count = (pattern: string) => [...code.matchAll(new RegExp(pattern, "g"))].length;
  return [count(String.raw`\b${BUILDS_CLIENT}`), count(String.raw`\breleaseOnDisconnect\(\s*${BUILDS_CLIENT}`)];
}

describe("the race harness's own clients", () => {
  const harness = read(HARNESS);
  const suites = [HARNESS, ...importedTestFiles(HARNESS, stripComments(harness))];
  const built = suites.map((file) => ({ file, clients: clientsBuilt(read(file)) }));

  it("reads the suites the harness imports, and the clients they build", () => {
    expect(suites).toContain(`${TESTS}/lodge-admission-races.realdb.test.ts`);
    expect(built.find(({ file }) => file === `${TESTS}/lodge-admission-races.realdb.test.ts`)?.clients).toEqual([2, 2]);
    expect(clientsBuilt("const a = new PrismaClient({}); // releaseOnDisconnect(new PrismaClient({}))")).toEqual([1, 0]);
    expect(clientsBuilt("a = new PrismaClient<P.O>({}); b = releaseOnDisconnect(new Client<P.O>({ adapter: c }));")).toEqual([2, 1]);
    expect(clientsBuilt("a = new PrismaClient<{ b: B; c: C }>({}); d = new Client<{ b: B; c: C }>({ adapter: e });")).toEqual([2, 0]);
    expect(clientsBuilt("db = new Client({ adapter: a }); pg = new Client({ connectionString: b });")).toEqual([1, 0]);
  });

  // MUTATION (ALP-1096): unwrap any one suite's client and this names the file.
  it("are all wrapped where they are built, so a finished suite lets them go", () => {
    expect(
      built.filter(({ clients: [all, wrapped] }) => all !== wrapped).map(({ file }) => file),
      "ALP-1096: wrap the client this suite builds: releaseOnDisconnect(new PrismaClient(...)), from ./support/release-on-disconnect",
    ).toEqual([]);
  });
});
