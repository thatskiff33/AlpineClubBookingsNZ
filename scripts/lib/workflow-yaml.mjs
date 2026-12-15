/**
 * The repository's one reader of GitHub workflow YAML (#2909).
 *
 * This repository declares no YAML parser (`yaml` is present only as a
 * transitive dependency of something else), and its readers run where nothing
 * is installed: the `verify` job's source gates run before `pnpm install` so
 * they cost a second rather than an install, and the status board's scheduled
 * job checks out `scripts/` alone. So this is Node built-ins only.
 *
 * It began inside `scripts/ci/check-workflow-suite-checkout-depth.mjs` and moved
 * here once the workflow gates, their tests and the status board's schedule
 * alarm (`scheduled-workflow-health.mjs`) all read workflows through it. Every
 * one of them imports this module, so they can never disagree about what a
 * workflow file says (INV-SSOT).
 */

/**
 * Reads the subset of YAML that GitHub workflow files actually use: block
 * mappings, block sequences, block scalars, and single-line plain/quoted
 * scalars.
 *
 * It THROWS on a construct it does not understand rather than returning a
 * partial tree. A parser that silently skipped a job would reintroduce exactly
 * the failure mode its gates exist to close — a green that certifies nothing.
 * If a future workflow trips it, widen the reader; do not delete the gate.
 */
export function parseWorkflowYaml(source) {
  const state = { lines: source.split(/\r?\n/), cursor: 0 };
  const document = parseNode(state, 0);
  return document ?? {};
}

function isBlankLine(line) {
  return line.trim().length === 0;
}

function isCommentLine(line) {
  return line.trimStart().startsWith("#");
}

function indentOf(line) {
  return line.length - line.trimStart().length;
}

function peekSignificant(state) {
  let index = state.cursor;
  while (
    index < state.lines.length &&
    (isBlankLine(state.lines[index]) || isCommentLine(state.lines[index]))
  ) {
    index += 1;
  }
  if (index >= state.lines.length) return null;
  return {
    index,
    indent: indentOf(state.lines[index]),
    content: state.lines[index].trim(),
  };
}

function startsSequenceItem(content) {
  return content === "-" || content.startsWith("- ");
}

function parseNode(state, indent) {
  const next = peekSignificant(state);
  if (!next || next.indent < indent) return null;
  if (startsSequenceItem(next.content)) return parseSequence(state, next.indent);
  return parseMapping(state, next.indent);
}

/**
 * Split `key: value`, `key:` or `key: | …` at the first colon that is followed by
 * whitespace or by end of line. Anything else is a value, which is what keeps
 * `NEXTAUTH_URL: http://localhost:3000` and `run: psql "$X" -c "…"` intact.
 */
function splitKey(content) {
  for (let index = 0; index < content.length; index += 1) {
    if (content[index] !== ":") continue;
    const following = content[index + 1];
    if (following === undefined || following === " " || following === "\t") {
      const key = content.slice(0, index).trim();
      if (key.length === 0) return null;
      return { key: unquote(key), rest: content.slice(index + 1).trim() };
    }
  }
  return null;
}

const BLOCK_SCALAR_HEADER = /^[|>][-+]?\d*$/;

function parseMapping(state, indent) {
  // YAML keys are data: even `__proto__` must remain an enumerable own key.
  const map = Object.create(null);
  for (;;) {
    const next = peekSignificant(state);
    if (!next || next.indent < indent) break;
    if (next.indent > indent) {
      throw new Error(
        `unexpected indentation at line ${next.index + 1}: ${next.content}`,
      );
    }
    if (startsSequenceItem(next.content)) break;

    const entry = splitKey(next.content);
    if (!entry) {
      throw new Error(
        `cannot read line ${next.index + 1} as a mapping entry: ${next.content}`,
      );
    }
    state.cursor = next.index + 1;

    if (entry.rest === "") {
      const child = peekSignificant(state);
      if (child && child.indent === indent && startsSequenceItem(child.content)) {
        // A sequence may sit at the same column as its key.
        map[entry.key] = parseSequence(state, indent);
      } else {
        map[entry.key] = parseNode(state, indent + 1);
      }
    } else if (BLOCK_SCALAR_HEADER.test(entry.rest)) {
      map[entry.key] = readBlockScalar(state, indent, entry.rest);
    } else {
      map[entry.key] = parseScalar(entry.rest);
    }
  }
  return map;
}

function parseSequence(state, indent) {
  const items = [];
  for (;;) {
    const next = peekSignificant(state);
    if (!next || next.indent !== indent) break;
    if (!startsSequenceItem(next.content)) break;

    if (next.content === "-") {
      state.cursor = next.index + 1;
      items.push(parseNode(state, indent + 1));
      continue;
    }

    const raw = state.lines[next.index];
    let contentAt = indent + 1;
    while (contentAt < raw.length && raw[contentAt] === " ") contentAt += 1;
    const rest = raw.slice(contentAt).trim();

    // Rewrite the dash away so the item body parses as an ordinary node whose
    // indentation is the column its first character already sits at.
    state.lines[next.index] = " ".repeat(contentAt) + raw.slice(contentAt);
    state.cursor = next.index;

    if (splitKey(rest)) {
      items.push(parseMapping(state, contentAt));
    } else {
      state.cursor = next.index + 1;
      items.push(parseScalar(rest));
    }
  }
  return items;
}

function readBlockScalar(state, keyIndent, header) {
  const folded = header.startsWith(">");
  const explicitIndent = /(\d+)/.exec(header);
  let contentIndent = explicitIndent
    ? keyIndent + Number(explicitIndent[1])
    : null;

  const collected = [];
  let index = state.cursor;
  while (index < state.lines.length) {
    const line = state.lines[index];
    if (isBlankLine(line)) {
      collected.push("");
      index += 1;
      continue;
    }
    const lineIndent = indentOf(line);
    if (lineIndent <= keyIndent) break;
    if (contentIndent === null) contentIndent = lineIndent;
    if (lineIndent < contentIndent) break;
    collected.push(line.slice(contentIndent));
    index += 1;
  }
  state.cursor = index;

  while (collected.length > 0 && collected.at(-1) === "") collected.pop();
  if (!folded) return collected.join("\n");

  let foldedText = "";
  for (const line of collected) {
    if (line === "") {
      foldedText += "\n";
      continue;
    }
    foldedText +=
      foldedText === "" || foldedText.endsWith("\n") ? line : ` ${line}`;
  }
  return foldedText;
}

/** Strip an unquoted trailing `# comment`, then unquote. */
function parseScalar(rest) {
  let quote = null;
  for (let index = 0; index < rest.length; index += 1) {
    const character = rest[index];
    if (quote) {
      if (character === quote) quote = null;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (character === "#" && (index === 0 || /\s/.test(rest[index - 1]))) {
      return unquote(rest.slice(0, index).trim());
    }
  }
  return unquote(rest.trim());
}

function unquote(value) {
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    return value.slice(1, -1).replace(/\\(.)/g, "$1");
  }
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replace(/''/g, "'");
  }
  return value;
}
