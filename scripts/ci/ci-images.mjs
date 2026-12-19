#!/usr/bin/env node
/**
 * Where a required CI job pulls its images from (Sekreton ALP-940, following
 * #5854).
 *
 * ## Why
 *
 * A hosted runner pulls from Docker Hub without signing in, on an IP address it
 * shares with every other tenant, and Docker Hub answers a busy address with
 * 429. That failed E2E jobs whose own change was fine. #5854 moved the
 * PostgreSQL and Mailpit services to public registries that serve the same
 * digests; this covers what was left: the Node base image of the app build,
 * the BuildKit image that Buildx boots, and the Caddy and PostgreSQL images two
 * steps of the image security gate run. Semgrep's reference is a plain
 * workflow value and needs no code (`SEMGREP_IMAGE` in `ci.yml`).
 *
 * Official images (Node, Caddy, PostgreSQL) come from Google's public mirror
 * of Docker Hub, the same host BuildKit and Semgrep already use. ECR Public
 * was the previous official-image host (ALP-940); anonymous pulls there
 * failed CI with "Data limit exceeded" (ALP-1005).
 *
 * ## What it guarantees
 *
 * - **One registry per image, chosen here, and no fallback.** Nothing retries
 *   Docker Hub, drops to a tag or tries a second registry. A pull the chosen
 *   registry cannot serve fails the job.
 * - **The digest is the production one.** The CI reference is derived from the
 *   production file when the job runs (`Dockerfile`, `docker-compose.yml`), so
 *   there is no second copy of a pin to drift. The registry only changes where
 *   the bytes come from; the digest still decides what they are.
 * - **Production is not touched.** `Dockerfile` and `docker-compose.yml` keep
 *   their upstream references, and the publish job builds from them. This
 *   script writes one file, `$RUNNER_TEMP/Dockerfile.ci`, which is never
 *   committed.
 * - **It refuses what it does not recognise.** The Dockerfile must have exactly
 *   the four stages below, spelled exactly as they are today. A new stage, a
 *   `COPY --from=<image>`, a `# syntax=` line or any other way of naming an
 *   image stops the job, with nothing written, until this script is taught the
 *   new shape. So does a character Docker's parser could read differently from
 *   this one, such as a carriage return. The check errs towards refusing: the
 *   text `from=` anywhere in an instruction is read as a source, in a `RUN`
 *   command's own words too. `deployment-image-contracts.test.ts` runs each
 *   refusal.
 *
 * ## Use
 *
 *     node scripts/ci/ci-images.mjs dockerfile            # the runner's own Docker builds
 *     node scripts/ci/ci-images.mjs dockerfile buildkit   # a Buildx job, as step `ci-images`
 *
 * Run from the checkout's root. `buildkit` also writes `buildkit-image=<ref>`
 * to `$GITHUB_OUTPUT` for `docker/setup-buildx-action`'s `driver-opts`. Both
 * print the full reference of every image they chose, so a run's log shows
 * which registry each one came from.
 *
 * Node built-ins only: the jobs run it with a bare `node`, before any install.
 */
import { appendFileSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

import { isMainModule } from "../lib/is-main-module.mjs";

/** Google's public mirror of Docker's official images, `docker.io/library/*`. */
const GCR_LIBRARY = "mirror.gcr.io/library/";

/**
 * The BuildKit image `docker/setup-buildx-action` boots, from Google's public
 * mirror of Docker Hub; without it the action pulls `moby/buildkit` from Docker
 * Hub. The tag is the one the action uses by default and the digest is that
 * tag's multi-architecture index. Refreshing it: docs/MAINTENANCE.md,
 * "Refreshing container image digests".
 */
const BUILDKIT_IMAGE =
  "mirror.gcr.io/moby/buildkit:buildx-stable-1@sha256:806a47f64ca083ba5729962932a9a5221cce2caf09948e20e671161835091f0c";

const DOCKERFILE = "Dockerfile";
const CI_DOCKERFILE = "Dockerfile.ci";
const USAGE = "usage: node scripts/ci/ci-images.mjs dockerfile [buildkit]";

/** The Dockerfile's stages, in order. `base` and `runner` start from Node; the others from `base`. */
const STAGES = ["base", "deps", "builder", "runner"];
const NODE_STAGES = new Set(["base", "runner"]);

const OFFICIAL_NAME = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/;
const TAG_AND_DIGEST = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}@sha256:[0-9a-f]{64}$/;

/**
 * The Google mirror reference for a Docker official image, same tag and digest.
 *
 * `reference` must be exactly `<name>:<tag>@sha256:<digest>`: no registry, no
 * publisher, both the tag and the full digest. Anything else throws, so a
 * caller cannot end up pulling a tag, or an image that is not the one it named.
 *
 * @param {string} name the official image the caller expects, e.g. `postgres`
 * @param {string} reference the production pin, as the production file spells it
 * @returns {string}
 */
export function gcrLibraryImage(name, reference) {
  if (typeof name !== "string" || !OFFICIAL_NAME.test(name)) {
    throw new Error(`${JSON.stringify(name)} is not the name of a Docker official image`);
  }
  const pinned =
    typeof reference === "string" &&
    reference.startsWith(`${name}:`) &&
    TAG_AND_DIGEST.test(reference.slice(name.length + 1));
  if (!pinned) {
    throw new Error(
      `${JSON.stringify(reference)} is not the official ${name} image pinned as ${name}:<tag>@sha256:<64 hex digits>`,
    );
  }
  return `${GCR_LIBRARY}${reference}`;
}

/**
 * A character Docker's parser and this script could read differently, so that
 * one sees an instruction where the other sees a comment, indentation or the
 * end of a line: a carriage return (Docker drops one before a line feed, which
 * joins lines this script reads apart), U+0085 (indentation to Docker, not to
 * JavaScript's `\s`), a byte-order mark (the reverse), and every other control,
 * format or white-space character bar the space, the tab and the line feed.
 */
const AMBIGUOUS_CHARACTER = /[^\P{Cc}\n\t]|[^\P{White_Space}\n\t ]|\p{Cf}/u;

/** Does this line start a FROM instruction? Any case, any indentation. */
const startsFrom = (line) => /^\s*from\b/i.test(line);
const isComment = (line) => /^\s*#/.test(line);
const continues = (line) => /\\[ \t]*$/.test(line);

/**
 * The CI Dockerfile: `text` with the two Node `FROM` lines moved to Google's
 * mirror, and every other byte as it was.
 *
 * Throws unless every way `text` names an image is one this recognises. The
 * checks read each line as written AND each instruction with its continuation
 * lines joined, so a keyword split across lines cannot slip past them.
 *
 * @param {string} text the production Dockerfile
 * @returns {{ text: string, nodeImage: string }}
 */
function ciDockerfile(text) {
  const lines = text.split("\n");
  lines.forEach((line, index) => {
    const ambiguous = AMBIGUOUS_CHARACTER.exec(line)?.[0];
    if (ambiguous !== undefined) {
      const codePoint = ambiguous.codePointAt(0)?.toString(16).toUpperCase().padStart(4, "0");
      throw new Error(
        `${DOCKERFILE}:${index + 1} holds the character U+${codePoint}, which Docker and this script could read differently; the only white space accepted is the space, the tab and the line feed`,
      );
    }
  });
  /** @type {string[]} */
  const declared = [];
  /** @type {string | undefined} */
  let nodePin;
  /** @type {string | undefined} */
  let nodeImage;
  /** @type {{ first: number, pieces: string[] } | undefined} */
  let instruction;

  /**
   * A `--from=` or `from=` source must be a stage already declared above it.
   *
   * Docker takes quotes and backslashes out of a flag before it reads it, so
   * `--fr\om=` and `--"from"=` are `--from=` too. The text is therefore read
   * twice, as written and with those characters removed; the second reading
   * can only find more sources, never fewer.
   */
  const checkSources = (joined, at) => {
    for (const reading of [joined, joined.replace(/["'\\]/g, "")]) {
      for (const [, source] of reading.matchAll(/\bfrom=([^\s,]*)/gi)) {
        if (!declared.includes(source)) {
          throw new Error(
            `${at} takes files from ${JSON.stringify(source)}, which is not an earlier stage of this Dockerfile (${declared.join(", ") || "none yet"})`,
          );
        }
      }
    }
  };

  const out = lines.map((line, index) => {
    const at = `${DOCKERFILE}:${index + 1}`;
    if (/^\s*#\s*(?:syntax|escape)\s*=/i.test(line)) {
      throw new Error(`${at} is a parser directive (${line.trim()}); a syntax directive pulls its own image, and neither is supported`);
    }
    // Docker drops a comment line, and inside a continued instruction a blank
    // one too, so neither ends the instruction being joined below.
    if (isComment(line) || (instruction !== undefined && line.trim() === "")) return line;

    let result = line;
    if (startsFrom(line)) {
      const expected = STAGES[declared.length];
      const match = /^FROM (\S+) AS (\S+)$/.exec(line);
      if (instruction !== undefined || !match) {
        throw new Error(`${at} is a FROM this script does not recognise (${JSON.stringify(line)}); it accepts exactly "FROM <source> AS <stage>" on one line`);
      }
      const [, source, stage] = match;
      if (stage !== expected) {
        throw new Error(`${at} declares stage ${JSON.stringify(stage)} where ${expected ? JSON.stringify(expected) : "no further stage"} is expected (the stages are ${STAGES.join(", ")}, in that order)`);
      }
      if (NODE_STAGES.has(stage)) {
        nodeImage = gcrLibraryImage("node", source);
        if (nodePin !== undefined && source !== nodePin) {
          throw new Error(`${at} pins ${source}, but the first stage pins ${nodePin}; the two Node references must be identical`);
        }
        nodePin = source;
        result = `FROM ${nodeImage} AS ${stage}`;
      } else if (source !== STAGES[0]) {
        throw new Error(`${at} builds stage ${JSON.stringify(stage)} from ${JSON.stringify(source)}; it must build from ${JSON.stringify(STAGES[0])}`);
      }
      declared.push(stage);
    } else {
      checkSources(line, at);
    }

    // The same two checks on the instruction as Docker reads it, continuation
    // lines joined, with and without their indentation.
    instruction ??= { first: index + 1, pieces: [] };
    instruction.pieces.push(continues(line) ? line.replace(/\\[ \t]*$/, "") : line);
    if (!continues(line)) {
      if (instruction.pieces.length > 1) {
        const span = `${DOCKERFILE}:${instruction.first}-${index + 1}`;
        for (const joined of [instruction.pieces.join(""), instruction.pieces.map((piece) => piece.trimStart()).join("")]) {
          if (startsFrom(joined)) throw new Error(`${span} is a FROM continued across lines, which this script does not recognise`);
          checkSources(joined, span);
        }
      }
      instruction = undefined;
    }
    return result;
  });

  if (declared.length !== STAGES.length || nodeImage === undefined) {
    throw new Error(`${DOCKERFILE} declares ${declared.length} stage(s) (${declared.join(", ") || "none"}); expected exactly ${STAGES.join(", ")}`);
  }
  return { text: out.join("\n"), nodeImage };
}

/**
 * @param {string[]} targets
 * @param {NodeJS.ProcessEnv} env
 */
function main(targets, env) {
  const buildkit = targets.length === 2 && targets[1] === "buildkit";
  if (targets[0] !== "dockerfile" || (targets.length !== 1 && !buildkit)) throw new Error(USAGE);

  // Everything is checked before anything is written, so a refusal leaves no
  // file and no output a later step could build from.
  const runnerTemp = env.RUNNER_TEMP;
  if (!runnerTemp || !statSync(runnerTemp, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`RUNNER_TEMP must name an existing directory to write ${CI_DOCKERFILE} to (it is ${JSON.stringify(runnerTemp)})`);
  }
  const outputPath = env.GITHUB_OUTPUT;
  if (buildkit && !outputPath) {
    throw new Error("GITHUB_OUTPUT is not set, so no later step could read the BuildKit image; refusing rather than letting Buildx pull its default from Docker Hub");
  }
  const source = readFileSync(DOCKERFILE);
  const text = source.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(source)) throw new Error(`${DOCKERFILE} is not valid UTF-8`);
  const ci = ciDockerfile(text);

  const target = path.join(runnerTemp, CI_DOCKERFILE);
  writeFileSync(target, ci.text);
  console.log(`CI app image base (${DOCKERFILE} stages ${[...NODE_STAGES].join(" and ")}): ${ci.nodeImage}`);
  console.log(`CI Dockerfile: ${target}`);
  if (buildkit && outputPath) {
    appendFileSync(outputPath, `buildkit-image=${BUILDKIT_IMAGE}\n`);
    console.log(`CI BuildKit image: ${BUILDKIT_IMAGE}`);
  }
}

if (isMainModule(import.meta.url)) {
  try {
    main(process.argv.slice(2), process.env);
  } catch (error) {
    console.error(`ci-images: ${error instanceof Error ? error.message : error}`);
    process.exit(1);
  }
}
