/**
 * Split a Bash command line into the simple commands it would run (#4462).
 *
 * The agent-rule hook asks "does any command in this line force-push?", which
 * a regular expression over the raw text cannot answer: `cd x && git push -f`
 * hides the push after an operator, and `git commit -m "never use npx"` only
 * MENTIONS a banned command inside quoted data. So the line is tokenised the
 * way a shell would, far enough to tell those apart:
 *
 * - `&&`, `||`, `;`, `|`, `&`, newlines, `( … )`, `{ … }` and control-flow
 *   keywords separate commands; `function NAME` and `coproc [NAME]` are read
 *   past, to the command they hold;
 * - quotes make data, but `$( … )` and backticks inside double quotes still run,
 *   so they are parsed as commands of their own, as are the ones written
 *   inside arithmetic (`$(( … ))`, `(( … ))`, `$[ … ]`), quoted there or
 *   not, and inside another pair of backticks;
 * - here-strings and quoted here-documents (`<<'EOF'`) are data; an unquoted
 *   here-document (`<<EOF`) is scanned like double-quoted text, because the
 *   shell runs its `$( … )` and backticks;
 * - ANSI-C quoting (`$'…'`) is one quoted word;
 * - redirections and their targets are not arguments, nor is the `{name}`
 *   that asks Bash to pick the file descriptor (`{fd}>file`);
 * - leading `VAR=value` assignments and wrappers (`env`, `timeout`, `nice`,
 *   `nohup`, `setsid`, `ionice`, `sudo`, `xargs`, `command`, `exec`,
 *   `pnpm exec`, …) are stripped, their options read as getopt reads them
 *   ({@link readOption}), and `bash -c '<script>'`, `eval`,
 *   `pnpm -c exec '<script>'` and `env -S '<words>'` are parsed recursively;
 * - a script `eval` or a shell's `-c` is given that the shell fills in
 *   (`eval "$x"`) cannot be read in full, so after what can be read of it
 *   the command {@link UNREADABLE_SCRIPT} is reported ({@link normalise}),
 *   as it is for a line nested deeper than {@link MAX_DEPTH};
 * - text the shell supplies at run time is marked with {@link UNREAD}: a
 *   `$variable`, `$( … )`, backticks, arithmetic, an unquoted glob (`*`, `?`,
 *   `[`), brace (`{a,b}`) or leading `~`, and the words `xargs` appends. Inside
 *   single quotes `$x` is literal text and is not marked;
 * - text Bash rewrites before the program sees it is marked the same way: a
 *   backslash escape in `$'…'` (`$'\x2d'` is `-`), which is not decoded here,
 *   and `$"…"`, whose `$` Bash drops.
 *
 * It is not a shell. It never throws on malformed input — an unterminated quote
 * simply ends the line — because the hook that calls it must fail open.
 * Node built-ins only; it runs before every Bash call an agent makes.
 */

/**
 * How deeply substitutions, subshells and scripts are read inside one another.
 * A line nested deeper is refused whole ({@link TOO_DEEP}).
 */
export const MAX_DEPTH = 8;

/**
 * Stands in a word for text the shell fills in when it runs the line, which
 * this splitter cannot read. A NUL never reaches a real argument, so a marked
 * word can never be mistaken for plain text.
 */
export const UNREAD = "\u0000";

/** Whether a word holds text the shell fills in at run time ({@link UNREAD}). */
export function isUnreadable(word) {
  return word.includes(UNREAD);
}

/**
 * The command {@link simpleCommands} reports for a script it could not read in
 * full, whichever of `eval`, a shell's `-c` or pnpm's shell mode ran it.
 * `eval` itself is always read past, so no command a line holds looks like it.
 */
const UNREADABLE_SCRIPT = ["eval", UNREAD];

/**
 * The raw command a parser at a depth past {@link MAX_DEPTH} reports in place
 * of what it would have read, and {@link normalise} turns into
 * {@link UNREADABLE_SCRIPT}: the line is refused rather than read in part.
 * Known by identity, so no command a line holds is mistaken for it.
 */
const TOO_DEEP = Object.freeze([...UNREADABLE_SCRIPT]);

/**
 * The text this splitter marks {@link UNREAD}, as a rule's reason names it:
 * one list, so each reason that tells an agent what to write out plainly
 * names the same kinds.
 */
export const UNREADABLE_TEXT = "shell variable, `$(…)`, backtick, glob, brace, leading `~`, `$'…'` escape or `$\"…\"`";

/** Whether `words` is the {@link UNREADABLE_SCRIPT} report. */
export function isUnreadableScript(words) {
  return words.length === UNREADABLE_SCRIPT.length && words.every((word, i) => word === UNREADABLE_SCRIPT[i]);
}

/** After `$`, what starts a parameter expansion (`$x`, `${x}`, `$1`, `$@`, …) rather than a literal `$`. */
const EXPANSION_START = /[A-Za-z_0-9{@*#?$!(-]/;

/** Words that start or join a compound command rather than name a program. */
const KEYWORDS = new Set(["!", "{", "}", "then", "do", "done", "else", "elif", "fi", "if", "while", "until", "esac"]);

/**
 * Read a backtick substitution whose body starts at `start`, pushing the
 * commands it runs to `commands`; returns the index just past the closing
 * backtick. Bash takes the body up to the next unescaped backtick, drops the
 * backslash before a backtick, `$` or backslash (and, inside double quotes,
 * before a `"`), and only then parses it. So an escaped backtick opens a
 * nested substitution: `echo \`git push\`` runs `git push`.
 */
function readBackticks(src, start, commands, depth, inDoubleQuotes = false) {
  const escapable = inDoubleQuotes ? '`$\\"' : "`$\\";
  let body = "";
  let i = start;
  while (i < src.length && src[i] !== "`") {
    if (src[i] === "\\" && i + 1 < src.length && escapable.includes(src[i + 1])) i += 1;
    body += src[i];
    i += 1;
  }
  commands.push(...parseSequence(body, 0, null, depth + 1).commands);
  return i + 1;
}

/** Whether a `$( … )`, `$(( … ))` or `$[ … ]` opens at `i`. */
function opensSubstitution(src, i) {
  return src[i] === "$" && (src[i + 1] === "(" || src[i + 1] === "[");
}

/**
 * Read arithmetic from `start` to the `close` that balances an `open` already
 * read: `{ end, commands }`, with the index just past that `close` (-1 when
 * there is none) and the commands the substitutions in it run. Arithmetic
 * runs those substitutions and nothing else. Bash matches the brackets past
 * quoted text, so a quoted `))` closes nothing, but a quote is otherwise
 * literal: Bash expands a `'$(git push)'` as it does text in double quotes.
 */
function readArithmetic(src, start, open, close, depth) {
  const commands = [];
  let level = 1;
  let i = start;
  while (i < src.length && level > 0) {
    const c = src[i];
    if (c === "\\") {
      i += 2;
    } else if (opensSubstitution(src, i)) {
      i = readSubstitution(src, i, commands, depth + 1);
    } else if (c === "`") {
      i = readBackticks(src, i + 1, commands, depth);
    } else if (c === '"') {
      i = readDoubleQuoted(src, i + 1, () => {}, commands, depth + 1);
    } else if (c === "'") {
      const quoteEnd = src.indexOf("'", i + 1);
      const end = quoteEnd === -1 ? src.length : quoteEnd;
      scanSubstitutions(src.slice(i + 1, end), commands, depth + 1);
      i = end + 1;
    } else {
      if (c === open) level += 1;
      else if (c === close) level -= 1;
      i += 1;
    }
  }
  return { end: level === 0 ? i : -1, commands };
}

/**
 * Read the arithmetic `((` at `start` opens, as `{ end, commands }` with the
 * index just past its `))`, or `null` when it is not arithmetic. As in Bash,
 * `((` opens arithmetic only when the `)` that closes its second parenthesis
 * is followed at once by another: `$((git push) )` and `$((a); (b))` are
 * command substitutions holding subshells.
 */
function readDoubleParenthesis(src, start, depth) {
  if (src[start] !== "(" || src[start + 1] !== "(") return null;
  const arithmetic = readArithmetic(src, start + 2, "(", ")", depth);
  if (arithmetic.end === -1 || src[arithmetic.end] !== ")") return null;
  return { end: arithmetic.end + 1, commands: arithmetic.commands };
}

/**
 * Read the `$( … )`, `$(( … ))` or `$[ … ]` whose `$` is at `start`, pushing
 * the commands it runs to `commands`; returns the index just past it.
 */
function readSubstitution(src, start, commands, depth) {
  if (depth > MAX_DEPTH) {
    commands.push(TOO_DEEP);
    return src.length;
  }
  if (src[start + 1] === "[") {
    const arithmetic = readArithmetic(src, start + 2, "[", "]", depth);
    commands.push(...arithmetic.commands);
    return arithmetic.end === -1 ? src.length : arithmetic.end;
  }
  const inner = readDoubleParenthesis(src, start + 1, depth) ?? parseSequence(src, start + 2, ")", depth + 1);
  commands.push(...inner.commands);
  return inner.end;
}

/** Read until the closing double quote, parsing substitutions as commands. */
function readDoubleQuoted(src, start, append, commands, depth) {
  append("");
  let i = start;
  while (i < src.length && src[i] !== '"') {
    const c = src[i];
    if (c === "\\") {
      const next = src[i + 1];
      if (next === "\n") {
        i += 2;
      } else if (next !== undefined && '"\\$`'.includes(next)) {
        append(next);
        i += 2;
      } else {
        append(c);
        i += 1;
      }
    } else if (opensSubstitution(src, i)) {
      i = readSubstitution(src, i, commands, depth);
      append(UNREAD);
    } else if (c === "`") {
      i = readBackticks(src, i + 1, commands, depth, true);
      append(UNREAD);
    } else if (c === "$" && EXPANSION_START.test(src[i + 1] ?? "")) {
      append(UNREAD + c);
      i += 1;
    } else {
      append(c);
      i += 1;
    }
  }
  return i + 1;
}

/** Parse the `$( … )`, `$(( … ))`, `$[ … ]` and backtick substitutions in unquoted here-document text, or in text quoted inside arithmetic. */
function scanSubstitutions(text, commands, depth) {
  let i = 0;
  while (i < text.length) {
    if (text[i] === "\\") {
      i += 2;
    } else if (opensSubstitution(text, i)) {
      i = readSubstitution(text, i, commands, depth);
    } else if (text[i] === "`") {
      i = readBackticks(text, i + 1, commands, depth);
    } else {
      i += 1;
    }
  }
}

/**
 * Skip the bodies of the here-documents opened on the line just ended. A
 * quoted delimiter makes the body data; an unquoted one leaves the shell to run
 * its substitutions, so those are parsed into `commands`.
 */
function skipHeredocBodies(src, start, pending, commands, depth) {
  let i = start;
  for (const { delimiter, stripTabs, quoted } of pending) {
    const bodyStart = i;
    let bodyEnd = src.length;
    while (i < src.length) {
      const newline = src.indexOf("\n", i);
      const lineEnd = newline === -1 ? src.length : newline;
      let line = src.slice(i, lineEnd);
      if (stripTabs) line = line.replace(/^\t+/, "");
      if (line === delimiter) {
        bodyEnd = i;
        i = lineEnd + 1;
        break;
      }
      i = lineEnd + 1;
    }
    if (!quoted) scanSubstitutions(src.slice(bodyStart, Math.min(bodyEnd, src.length)), commands, depth);
  }
  return Math.min(i, src.length);
}

/** Read a here-document delimiter word, removing any quoting. */
function readHeredocDelimiter(src, start) {
  let i = start;
  while (src[i] === " " || src[i] === "\t") i += 1;
  let delimiter = "";
  let quoted = false;
  while (i < src.length && !/[\s;&|<>()]/.test(src[i])) {
    const c = src[i];
    // `$'EOF'` and `$"EOF"`: bash drops the `$`, so the delimiter is `EOF`.
    if (c === "$" && (src[i + 1] === "'" || src[i + 1] === '"')) {
      i += 1;
      continue;
    }
    if (c === "'" || c === '"') {
      quoted = true;
      const close = src.indexOf(c, i + 1);
      const end = close === -1 ? src.length : close;
      delimiter += src.slice(i + 1, end);
      i = end + 1;
    } else if (c === "\\") {
      quoted = true;
      delimiter += src[i + 1] ?? "";
      i += 2;
    } else {
      delimiter += c;
      i += 1;
    }
  }
  return { delimiter, quoted, end: i };
}

/**
 * Parse commands from `start` until `terminator` (`)` or the end).
 * Returns the raw word lists and the index just past the terminator.
 */
function parseSequence(src, start, terminator, depth) {
  const commands = [];
  if (depth > MAX_DEPTH) return { commands: [TOO_DEEP], end: src.length };
  let words = [];
  let word = null;
  let redirectTarget = false;
  let heredocs = [];
  let i = start;

  const append = (text) => {
    word = (word ?? "") + text;
  };
  const endWord = () => {
    if (word === null) return;
    if (redirectTarget) redirectTarget = false;
    else words.push(word);
    word = null;
  };
  const endCommand = () => {
    endWord();
    redirectTarget = false;
    if (words.length > 0) commands.push(words);
    words = [];
  };

  while (i < src.length) {
    const c = src[i];
    if (c === terminator) {
      endCommand();
      return { commands, end: i + 1 };
    }
    if (c === "\\") {
      if (src[i + 1] !== "\n" && i + 1 < src.length) append(src[i + 1]);
      i += 2;
    } else if (c === "$" && src[i + 1] === "'") {
      // ANSI-C quoting: one word, in which a backslash escapes the next
      // character, so `\'` does not close it. Bash rewrites each escape
      // (`\x2d` is `-`); this does not, so the escape is marked unreadable.
      let j = i + 2;
      let text = "";
      while (j < src.length && src[j] !== "'") {
        if (src[j] === "\\" && j + 1 < src.length) {
          text += UNREAD + src[j + 1];
          j += 2;
        } else {
          text += src[j];
          j += 1;
        }
      }
      append(text);
      i = j + 1;
    } else if (c === "$" && src[i + 1] === '"') {
      // A string Bash may translate: it drops the `$`, so `--squ$"ash"` is
      // `--squash`. The quoted text is read next, as part of this word.
      append(UNREAD);
      i += 1;
    } else if (c === "'") {
      const close = src.indexOf("'", i + 1);
      const end = close === -1 ? src.length : close;
      append(src.slice(i + 1, end));
      i = end + 1;
    } else if (c === '"') {
      i = readDoubleQuoted(src, i + 1, append, commands, depth);
    } else if (c === "`") {
      i = readBackticks(src, i + 1, commands, depth);
      append(UNREAD);
    } else if (opensSubstitution(src, i)) {
      i = readSubstitution(src, i, commands, depth);
      append(UNREAD);
    } else if (c === "$" && EXPANSION_START.test(src[i + 1] ?? "")) {
      append(UNREAD + c);
      i += 1;
    } else if (c === "{" && word === null && /^\{[A-Za-z_][A-Za-z0-9_]*\}[<>]/.test(src.slice(i))) {
      // `{fd}>file`: Bash picks the descriptor and names it `fd`. The
      // redirection that follows is read as any other.
      i = src.indexOf("}", i) + 1;
    } else if (c === "{" && /^\{(?:owner|repo|branch)\}/.test(src.slice(i))) {
      append(c);
      i += 1;
    } else if (c === "*" || c === "?" || c === "[" || (c === "~" && word === null) || (c === "{" && (word !== null || !/^[\s;&|<>()]?$/.test(src[i + 1] ?? ""))) ) {
      // A glob, a tilde, or a brace expansion; a lone `{` opens a group.
      append(UNREAD + c);
      i += 1;
    } else if (c === "#" && word === null) {
      while (i < src.length && src[i] !== "\n") i += 1;
    } else if (c === " " || c === "\t" || c === "\r") {
      endWord();
      i += 1;
    } else if (c === "\n") {
      endCommand();
      i = skipHeredocBodies(src, i + 1, heredocs, commands, depth);
      heredocs = [];
    } else if (c === "&" && src[i + 1] === ">") {
      endWord();
      i += 1;
    } else if (c === ";" || c === "|" || c === "&") {
      endCommand();
      i += 1;
      while (src[i] === ";" || src[i] === "|" || src[i] === "&") i += 1;
    } else if (c === "(") {
      endCommand();
      // `(( … ))` and `for (( … ))` are arithmetic on the terms `$(( … ))` is.
      const arithmetic = readDoubleParenthesis(src, i, depth);
      const inner = arithmetic ?? parseSequence(src, i + 1, ")", depth + 1);
      commands.push(...inner.commands);
      i = inner.end;
    } else if (c === ")") {
      endCommand();
      i += 1;
    } else if (c === "<" || c === ">") {
      if (word !== null && /^\d+$/.test(word)) word = null;
      endWord();
      if (src.startsWith("<<<", i)) {
        i += 3;
        redirectTarget = true;
      } else if (src.startsWith("<<", i)) {
        i += 2;
        const stripTabs = src[i] === "-";
        if (stripTabs) i += 1;
        const read = readHeredocDelimiter(src, i);
        if (read.delimiter) heredocs.push({ delimiter: read.delimiter, stripTabs, quoted: read.quoted });
        i = read.end;
      } else {
        i += 1;
        while (src[i] === ">" || src[i] === "<" || src[i] === "&" || src[i] === "|") i += 1;
        redirectTarget = true;
      }
    } else {
      append(c);
      i += 1;
    }
  }
  endCommand();
  return { commands, end: src.length };
}

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=/;

/**
 * Whether a word is a leading assignment. A subscript's `[` is marked as a
 * glob ({@link UNREAD}), so the mark is set aside first: `A[0]=1 git push`
 * runs `git push` once Bash has said `A[0]` is not a valid identifier.
 */
function isAssignment(word) {
  return ASSIGNMENT.test(word.replaceAll(UNREAD, ""));
}

/**
 * Each wrapper's options that take a value, short and long: the one list
 * {@link readOption} reads them from. An option whose value is optional
 * (`xargs --max-lines[=n]`, `env --ignore-signal[=SIG]`, `sudo -E`) is not
 * here: its value is only ever attached, so the next word is never part of it
 * ({@link WRAPPER_ATTACHED_VALUE_OPTIONS} has the short ones).
 * Checked against coreutils 9.7, findutils 4.10.0, util-linux 2.41.5,
 * sudo 1.9.16, GNU time 1.9 and Bash 5.2 (`exec -a`). Only those: a BSD
 * option of another name that takes a value (`env -P`, `xargs -J`) is read
 * as a switch, a limit `rules.mjs` states.
 */
const WRAPPER_VALUED_OPTIONS = {
  env: new Set(["-u", "--unset", "-C", "--chdir", "-S", "--split-string", "-a", "--argv0"]),
  exec: new Set(["-a"]),
  nice: new Set(["-n", "--adjustment"]),
  sudo: new Set([
    ...["-u", "--user", "-g", "--group", "-h", "--host", "-p", "--prompt", "-C", "--close-from", "-D", "--chdir"],
    ...["-R", "--chroot", "-r", "--role", "-t", "--type", "-U", "--other-user", "-T", "--command-timeout"],
  ]),
  xargs: new Set([
    ...["-n", "--max-args", "-I", "-L", "-P", "--max-procs", "-d", "--delimiter", "-E", "-s", "--max-chars", "-a", "--arg-file"],
    "--process-slot-var",
  ]),
  // The program, as `command time` or `/usr/bin/time` runs it; Bash's keyword takes only `-p`.
  time: new Set(["-f", "--format", "-o", "--output"]),
  timeout: new Set(["-s", "--signal", "-k", "--kill-after"]),
  stdbuf: new Set(["-i", "--input", "-o", "--output", "-e", "--error"]),
  ionice: new Set(["-c", "--class", "-n", "--classdata", "-p", "--pid", "-P", "--pgid", "-u", "--uid"]),
};

/**
 * Each wrapper's short options whose value is optional, so only ever attached:
 * the rest of the word is that value, not more options. `xargs -in gh` is
 * `--replace=n` running `gh`, though `-n` alone takes the next word. xargs's
 * `-l` is the same but needs no entry: its value is a number, and no option
 * here is a digit.
 */
const WRAPPER_ATTACHED_VALUE_OPTIONS = { xargs: new Set(["-i", "-e"]) };

/**
 * The options in `options` that a `--word` names: in full, or as a prefix,
 * which `getopt_long` and git accept when it is unique (`--sig` for
 * `--signal`). A prefix of several is an error in the program itself, so
 * returning them all reads no command that runs differently. A `=value` on the
 * word is not part of the name.
 */
export function longOptionsNamed(word, options) {
  const name = word.split("=", 1)[0];
  if (!name.startsWith("--") || name === "--") return [];
  return [...options].filter((option) => option.startsWith(name));
}

/**
 * Read the option word at `words[i]` as getopt does: `{ options, value, next }`
 * with the `valued` options it names (none for a switch), their value, and the
 * index of the word after it. A long option may be abbreviated
 * ({@link longOptionsNamed}); a short cluster (`-iu`) is read letter by letter
 * up to its first valued letter, or its first `attachedOnly` letter, whose
 * value the rest of the word is. The value is the text attached (`-n5`,
 * `--signal=KILL`), else the next word.
 */
function readOption(words, i, valued, attachedOnly = new Set()) {
  const word = words[i];
  let options = [];
  let attached = null;
  if (word.startsWith("--")) {
    options = longOptionsNamed(word, valued);
    if (word.includes("=")) attached = word.slice(word.indexOf("=") + 1);
  } else {
    for (let j = 1; j < word.length && options.length === 0; j += 1) {
      if (attachedOnly.has(`-${word[j]}`)) break;
      if (!valued.has(`-${word[j]}`)) continue;
      options = [`-${word[j]}`];
      if (j < word.length - 1) attached = word.slice(j + 1);
    }
  }
  if (options.length === 0) return { options, value: null, next: i + 1 };
  return attached === null ? { options, value: words[i + 1] ?? "", next: i + 2 } : { options, value: attached, next: i + 1 };
}

/** Skip a wrapper's own options, each with the value it takes. */
function skipOptions(words, start, valued = new Set(), attachedOnly = new Set()) {
  let i = start;
  while (i < words.length && words[i].startsWith("-") && words[i] !== "-") {
    if (words[i] === "--") return i + 1;
    i = readOption(words, i, valued, attachedOnly).next;
  }
  return i;
}

/**
 * What `env -S` reads differently from Bash, whose reader splits the value
 * here: env's own backslash escapes; an operator, redirection, parenthesis or
 * backtick, which env passes on as an argument; a `#` comment, which runs to
 * the end of the value, not of the line; and the white space only env splits on.
 */
const ENV_SPLITS_DIFFERENTLY = /[\\;&|<>()`#\v\f\r]/;

/**
 * The words `env -S '<words>'` (or `--split-string`) runs: env splits the
 * value into words and goes on reading options from them, so the result is
 * `env` again with the split words in place of the option. `null` without one,
 * or `UNREAD` for a value that cannot be split here: one with text the shell
 * fills in, which may hold the spaces that end a word, or with anything
 * {@link ENV_SPLITS_DIFFERENTLY} names.
 */
function envSplitString(words, depth) {
  let i = 1;
  while (i < words.length && words[i].startsWith("-") && words[i] !== "-" && words[i] !== "--") {
    const { options, value, next } = readOption(words, i, WRAPPER_VALUED_OPTIONS.env);
    if (options.includes("-S") || options.includes("--split-string")) {
      if (ENV_SPLITS_DIFFERENTLY.test(value) || isUnreadable(value)) return UNREAD;
      const split = parseSequence(value, 0, null, depth + 1).commands;
      if (split.includes(TOO_DEEP)) return UNREAD;
      return ["env", ...split.flat(), ...words.slice(next)];
    }
    i = next;
  }
  return null;
}

/** Wrappers none of whose options takes a value. */
const PLAIN_WRAPPERS = new Set(["nohup", "builtin", "noglob", "command", "setsid"]);
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);

/**
 * Bash's multi-character options, which it takes with one dash or two
 * (`-login`, `--login`) and only before the single-letter ones. Checked
 * against Bash 5.2. The other shells are read as Bash is.
 */
const SHELL_LONG_OPTIONS = new Set([
  ...["debug", "debugger", "dump-po-strings", "dump-strings", "help", "init-file", "login", "noediting"],
  ...["noprofile", "norc", "posix", "pretty-print", "rcfile", "restricted", "verbose", "version"],
]);
/** The ones that take the next word as their value. */
const SHELL_VALUED_LONG_OPTIONS = new Set(["init-file", "rcfile"]);

/** The program a word names, without its directory. */
function programName(word) {
  return word.slice(word.lastIndexOf("/") + 1);
}

/** The pnpm options, before a subcommand or after `exec`, that take the next word as their value. */
const PNPM_VALUED_OPTIONS = new Set(["-C", "--dir", "-F", "--filter", "--filter-prod", "--reporter", "--loglevel", "--resume-from"]);

/** The pnpm subcommands a rule reads: what `exec` runs, and `dlx`. */
const PNPM_READ_SUBCOMMANDS = new Set(["exec", "dlx"]);

/**
 * `[subcommand, rest]` for pnpm, past its global options. An `exec` or `dlx`
 * is found among the options and any word that may be an option's value
 * (`pnpm --workspace-concurrency 2 exec …`), as pnpm has more valued options
 * than a list here would keep up with. Another subcommand is found past the
 * options {@link PNPM_VALUED_OPTIONS} names.
 */
export function pnpmSubcommand(words) {
  for (let j = 1; j < words.length && words[j] !== "--"; j += 1) {
    if (PNPM_READ_SUBCOMMANDS.has(words[j])) return [words[j], words.slice(j + 1)];
    const mayBeValue = words[j - 1].startsWith("-") && !words[j - 1].includes("=");
    if (!words[j].startsWith("-") && !mayBeValue) break;
  }
  let i = 1;
  while (i < words.length && words[i].startsWith("-")) i += PNPM_VALUED_OPTIONS.has(words[i]) ? 2 : 1;
  return [words[i], words.slice(i + 1)];
}

/** The pnpm options read to tell whether one turns on shell mode: a valued one ends a cluster before its `c`. */
const PNPM_SHELL_MODE_READ = new Set([...PNPM_VALUED_OPTIONS, "-c", "--shell-mode"]);

/** Whether a pnpm option word turns on shell mode: `-c`, in a cluster or not (`-rc`, not `-Fc`), or `--shell-mode` or a prefix of it. */
function isPnpmShellMode(option) {
  const { options } = readOption([option], 0, PNPM_SHELL_MODE_READ);
  return options.includes("-c") || options.includes("--shell-mode");
}

/**
 * The script a shell's `-c` runs, or `undefined` when the shell has no `-c`
 * or no script after it. Bash reads every option before the script
 * (`bash -c -e '<script>'`, `bash -c -- '<script>'`), so the script is the
 * first word after them, and a `-c` later than that is the script's own
 * argument (`bash run.sh -c x`). A cluster opens with `-` or `+`, and Bash
 * takes `+c` as it takes `-c`. Each `o` and `O` takes a word after the
 * cluster (`-ooc pipefail errexit`), and `-` or `--` ends the options. A
 * word the hook cannot read is passed over before a `-c`, as an option or the
 * script file it may be, and taken for the script after one.
 */
function shellScript(words) {
  let i = 1;
  for (; i < words.length && /^--?[a-z]/.test(words[i]); i += 1) {
    const name = words[i].replace(/^--?/, "");
    if (!SHELL_LONG_OPTIONS.has(name)) break;
    if (SHELL_VALUED_LONG_OPTIONS.has(name)) i += 1;
  }
  let runsScript = false;
  for (; i < words.length; i += 1) {
    const word = words[i];
    if (word === "-" || word === "--") {
      i += 1;
      break;
    }
    if (isUnreadable(word) && !runsScript) continue;
    if (!/^[-+]/.test(word)) break;
    if (word.includes("c")) runsScript = true;
    i += word.match(/[oO]/g)?.length ?? 0;
  }
  return runsScript ? words[i] : undefined;
}

/**
 * Strip assignments, keywords and wrappers from one raw word list; expand
 * `bash -c` and `eval`. Pushes zero or more normalised commands to `out`.
 *
 * A script the shell fills in (`eval "$x"`, `bash -c "echo $x"`) could run
 * anything, so after whatever can be read of it {@link UNREADABLE_SCRIPT} is
 * pushed for a rule to refuse. One script is let through: a single
 * substitution and nothing else (`eval "$(fnm env)"`), whose own command is
 * read as usual. What that command prints is no more readable than a script
 * file. The words `xargs` appends are marked the same way, so a script that
 * is only those (`… | xargs sh -c`) is let through with it.
 */
function normalise(rawWords, out, depth) {
  if (rawWords === TOO_DEEP) {
    out.push([...UNREADABLE_SCRIPT]);
    return;
  }
  let words = rawWords;
  for (;;) {
    let i = 0;
    while (i < words.length && (isAssignment(words[i]) || KEYWORDS.has(words[i]))) i += 1;
    words = words.slice(i);
    if (words.length === 0) return;
    const program = programName(words[0]);
    if (program === "command" && /^-[vV]/.test(words[1] ?? "")) return;
    const split = program === "env" ? envSplitString(words, depth) : null;
    if (split === UNREAD) {
      out.push([program, UNREAD]);
      return;
    }
    if (program === "function") {
      // `function NAME`, then the compound command the keyword loop opens.
      words = words.slice(2);
    } else if (program === "coproc") {
      // Bash takes a name only before a compound command: `coproc NAME { …; }`.
      words = words.slice(KEYWORDS.has(words[2]) ? 2 : 1);
    } else if (program === "pnpm") {
      const [sub, rest] = pnpmSubcommand(words);
      if (sub !== "exec") break;
      // pnpm 11 reads its options before `exec` and after it, up to the first other word or `--`. In
      // shell mode (`pnpm -c exec '<script>'`, `pnpm exec -c '<script>'`) it gives the words left to a
      // shell, as `eval` does; otherwise it runs them.
      const start = skipOptions(rest, 0, PNPM_VALUED_OPTIONS);
      const options = [...words.slice(1, -rest.length - 1), ...rest.slice(0, start)];
      words = options.some(isPnpmShellMode) ? ["eval", ...rest.slice(start)] : rest.slice(start);
    } else if (split) {
      words = split;
      depth += 1;
    } else if (PLAIN_WRAPPERS.has(program)) {
      words = words.slice(skipOptions(words, 1));
    } else if (Object.hasOwn(WRAPPER_VALUED_OPTIONS, program)) {
      let next = skipOptions(words, 1, WRAPPER_VALUED_OPTIONS[program], WRAPPER_ATTACHED_VALUE_OPTIONS[program]);
      if (program === "env" && words[next] === "-") next += 1;
      // env and sudo take any word holding `=` as an assignment, whatever its name: `a-b=1`.
      if (program === "env" || program === "sudo") while (words[next]?.includes("=")) next += 1;
      if (program === "timeout") next += 1;
      // xargs appends words from its input, which the hook never sees.
      words = program === "xargs" ? [...words.slice(next), UNREAD] : words.slice(next);
    } else {
      break;
    }
  }
  const program = programName(words[0]);
  let script;
  if (SHELLS.has(program)) script = shellScript(words);
  else if (program === "eval") script = words.slice(words[1] === "--" ? 2 : 1).join(" ");
  if (script === undefined) {
    out.push([program, ...words.slice(1)]);
    return;
  }
  for (const inner of parseSequence(script, 0, null, depth + 1).commands) {
    normalise(inner, out, depth + 1);
  }
  if (isUnreadable(script) && script !== UNREAD) out.push([...UNREADABLE_SCRIPT]);
}

/**
 * Every simple command a Bash line would run, each as `[program, ...args]` with
 * the program reduced to its base name. Never throws.
 */
export function simpleCommands(source) {
  if (typeof source !== "string" || source.length === 0) return [];
  const out = [];
  for (const raw of parseSequence(source, 0, null, 0).commands) normalise(raw, out, 0);
  return out;
}
