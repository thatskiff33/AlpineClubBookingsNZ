import {
  CREDENTIAL_KEYS,
  CREDENTIAL_KEY_FRAGMENTS,
  SENSITIVE_JSON_KEYS,
  normalizedNames,
} from "@/lib/sensitive-json-keys";
import { DIETARY_KEY_FRAGMENTS } from "@/lib/member-dietary-field";
import {
  EMAIL_ADDRESS_VALUE_PATTERNS,
  EMAIL_AT_SIGN,
} from "@/lib/email-address-patterns";
import { escapeRegExp } from "@/lib/escape-regexp";
import {
  CREDENTIAL_NAME_ALTERNATIVES,
  isTokenQueryKey,
  nameAlternatives,
  redactTokenPaths,
  redactTokenQueries,
} from "@/lib/token-bearing-url";
import { UUID_SHAPE } from "@/lib/uuid-shape";

export const REDACTED_SECRET = "[REDACTED]";
/** This redactor's own mark, as a pattern reads it. */
const MARK = escapeRegExp(REDACTED_SECRET);
/** Where JSON may start in a line: a bracket that does not open this redactor's own mark. */
const JSON_START = new RegExp(`(?!${MARK})[{[]`);

/**
 * Recursion and failure bounds for the object walk (#2683).
 *
 * `redactSensitiveJson` used to recurse with no depth limit and no
 * circular-reference guard. Hand it a Prisma result carrying a self-referencing
 * relation — a member whose family group lists the member — and it recursed
 * until the stack overflowed. Because this redactor sits inside pino's `log`
 * formatter (`src/lib/logger.ts`) and Sentry's `beforeSend` in all THREE Sentry
 * surfaces (`src/instrumentation-client.ts`, `sentry.server.config.ts`,
 * `sentry.edge.config.ts`), the overflow happened while the server was trying
 * to LOG something, usually from inside an error handler: the process died
 * instead of recording why it was unhappy. That is an availability failure, not
 * only a privacy one.
 *
 * TWO ENTRY POINTS, because a log line and a stored record want different
 * things from the same redaction rules:
 *
 *   - `redactSensitiveJson` is the LOG/Sentry path. It caps depth at 6, because
 *     nothing downstream needs the tail of a runaway structure and the formatter
 *     must stay cheap.
 *   - `redactSensitiveRecord` is the STORED-or-DISPLAYED path — `sanitizeForJson`
 *     in `src/lib/xero-sync.ts` writes `XeroSyncOperation.requestPayload` /
 *     `responsePayload` through it, and the admin Xero panels render through it.
 *     Those are persisted records and the admin's only view of them, several
 *     written by read-modify-write cycles that re-persist what they read, so a
 *     cut branch is permanent and compounds. It therefore keeps the circular
 *     guard (which it never had) and drops the log depth cap to a bound no real
 *     Xero payload approaches. Measured: at the log cap an invoice update lost
 *     `lineItems[].tracking`, silently and forever.
 *
 * TRUNCATION IS ALWAYS VISIBLE. A branch cut by the depth cap is replaced by
 * the literal `[TRUNCATED]`, a back-reference by `[Circular]`, a value whose own
 * getter threw by `[UNREADABLE]`, and a walk that failed outright by
 * `[REDACTION_FAILED]`. Nothing is dropped, emptied or silently flattened — a
 * redactor that quietly deleted fields would hide the very error context the log
 * exists to capture, which is exactly the trade this guard must not make.
 *
 * Only OBJECTS and ARRAYS are subject to the cap. Scalars are returned at any
 * depth, and an `Error` renders its name, message and stack at any depth too —
 * only its recursive parts (`cause`, `AggregateError.errors`, attached own
 * properties such as Prisma's `code`/`meta`) are bounded. An error message that
 * vanished because the object around it was deep is the one loss a log redactor
 * must never cause.
 *
 * THREE DIFFERENCES from the audit-metadata sanitiser at `src/lib/audit.ts`,
 * which this otherwise mirrors (same cap value, same marker strings):
 *
 *  1. The WeakSet here tracks the ANCESTOR PATH — an object is removed again on
 *     the way back out — rather than every object ever visited. `audit.ts` never
 *     removes, so the second sibling reference to one shared object is reported
 *     as `[Circular]` when nothing is circular at all. In an audit row that is a
 *     cosmetic loss; in a log line it would blank a payload an operator is
 *     reading to diagnose an incident.
 *  2. Because ancestor-only tracking re-renders a shared subtree once per path
 *     that reaches it, rendered subtrees are MEMOISED by identity and depth,
 *     which is what `audit.ts`'s visited-set gets for free by being wrong about
 *     siblings. A subtree whose rendering CONSULTED the ancestor set (it
 *     contains a `[Circular]` marker) is path-dependent and is therefore never
 *     memoised.
 *  3. The log path carries an OUTPUT BUDGET (`MAX_LOG_REDACTION_ENTRIES`) that
 *     `audit.ts` has no equivalent of, and does not carry `audit.ts`'s size caps
 *     (50 array items, 75 object keys, 1000-character strings) at all.
 *
 * That third difference is worth the detail, because the obvious answers are
 * both wrong. A seven-object diamond measured 5.2 MB of output at a fan-out of
 * 8 and 19.7 MB at 10, inside pino's formatter and three Sentry `beforeSend`s.
 *
 *   - `audit.ts`'s caps do not bound it. The blow-up is fan-out RAISED TO the
 *     depth, and a fan-out of 8 never reaches a 75-key or 50-item cap.
 *   - Memoisation does not bound it either. It bounds the WALK — measured, the
 *     same graph renders 6 distinct objects in under a millisecond — but JSON
 *     has no syntax for a reference, so `JSON.stringify` expands every shared
 *     subtree again on the way out. The walk became linear and the bytes did
 *     not move.
 *
 * So the budget counts the ENTRIES a single top-level redaction may emit — every
 * object key and array item — a memo hit costing what its subtree costs, and the
 * branch that exhausts it says `[TRUNCATED]`. It is set far above any real log payload — a Prisma member with
 * its relations is a couple of hundred nodes — so nothing an operator actually
 * reads is affected, and a pathological graph is bounded in bytes rather than
 * only in time. The string cap stays off: clipping at 1000 characters would cut
 * the tail off every stack trace, which is the diagnostic the log exists to
 * carry.
 *
 * COVERAGE IS BY KEY SPELLING, and is therefore not exhaustive — see
 * INV-PRIV-011. A person field reaches a log redacted only if its key matches
 * one of the names below. Emails and phone numbers have a second, value-shaped
 * net; names and addresses have none, because nothing about the string
 * "12 Example Street" identifies it as an address. A caller that invents a new
 * spelling, or composes a person's name into a key this list does not know, is
 * the gap — which is why the call sites that did so are fixed at source.
 */
const MAX_LOG_REDACTION_DEPTH = 6;
/**
 * Entries — object keys plus array items — one log-path redaction may emit. See
 * the note above on why neither a depth cap, nor `audit.ts`'s size caps, nor
 * memoisation bounds the serialised size of a shared subtree on their own.
 *
 * Entries rather than nodes, because output size tracks the number of key/value
 * pairs written, not the number of containers: a budget counted in containers
 * lets a wide one through at a hundred times the bytes of a narrow one. Two
 * orders of magnitude above any real log payload, and roughly a quarter of a
 * megabyte at its very worst.
 */
const MAX_LOG_REDACTION_ENTRIES = 10_000;
/**
 * The stored/displayed bound. The ancestor guard already guarantees termination
 * for any finite object graph, so this is a backstop against a pathologically
 * deep (or synthesising, e.g. Proxy-generated) structure rather than a content
 * policy. No Xero request or response payload comes close to it.
 *
 * The stored path has NO output budget: a Xero payload is a tree parsed from the
 * provider's own JSON, not a shared graph, so the blow-up the log budget exists
 * for cannot arise — and truncating a persisted record is the exact harm this
 * split was made to stop.
 */
const MAX_RECORD_REDACTION_DEPTH = 100;
const TRUNCATED_BRANCH = "[TRUNCATED]";
const CIRCULAR_REFERENCE = "[Circular]";
const UNREADABLE_VALUE = "[UNREADABLE]";
const REDACTION_FAILED = "[REDACTION_FAILED]";

const SENSITIVE_JSON_KEY_FRAGMENTS = new Set([
  "email",
  "phone",
  "paymentmethod",
  "charge",
  "clientreferenceid",
  // AI help assistant (#2211): a free-text question, its transcript, and the
  // client-supplied page state are user content that must never land in a log
  // or audit payload. Fragment matches also cover keys like "questionChars".
  "question",
  "transcript",
  "pagecontext",
  ...normalizedNames(CREDENTIAL_KEY_FRAGMENTS),
  // Person fields (#2683), from `Member` in prisma/schema.prisma. Emails and
  // phone numbers are caught a second time by the value-shaped patterns below,
  // so a missing key name still cannot leak one. Names and addresses have NO
  // such fallback — nothing about the string "12 Example Street" identifies it
  // as an address — so the key name is the only line of defence and these are
  // fragments rather than exact keys: `memberFirstName`, `actor_last_name` and
  // `Contact.FirstName` all have to be caught, not just `firstName`.
  //
  // `street` and `postal` cover streetAddressLine1/2, streetCity, streetRegion,
  // streetPostalCode, streetCountry and their postal twins in one fragment
  // each; `addressline` additionally covers Xero's own `AddressLine1` shape,
  // which carries neither prefix. They also catch a handful of adjacent
  // booleans (`postalSameAsPhysical`, `showGender`, `showOccupation`) whose
  // redaction costs a log reader nothing — the same accepted trade as
  // `emailedAt`, noted on `isSensitiveJsonKey` below.
  //
  // The COMPOSED spellings (`memberName`, `guestName`, …) are the ones a server
  // route invents when it joins a first and last name together for a message.
  // They were documented as a known gap once; a gap in a redactor is work, not
  // a note (AGENTS.md "Residual risks are resolved in the PR"), so they are on the list. `memberName` in particular
  // is first-party, composed in at least six server routes, and was filed as
  // "Xero's own" — it is not.
  "firstname",
  "lastname",
  "middlename",
  "givenname",
  "familyname",
  "surname",
  "fullname",
  "membername",
  "guestname",
  "contactname",
  "dateofbirth",
  "gender",
  "occupation",
  // Dietary/allergy information (#2941, `INV-PRIV-022`): special-category
  // data, including children's. Nothing identifies such a value by its shape,
  // so the key is the only defence. The fragments are the ONE list the audit
  // sanitizer also reads (`DIETARY_KEY_FRAGMENTS`). The accepted collateral is
  // the `showDietaryRequirements` toggle boolean, the same trade as
  // `showOccupation` above.
  ...DIETARY_KEY_FRAGMENTS,
  "street",
  "postal",
  "addressline",
]);
/**
 * `name` is NOT on either list. It is the key for lodges, rooms, membership
 * types, email templates, modules, fee schedules and Xero contact groups, and
 * `xero-operation-summaries.ts` reads `defaultGroup.name` and the resulting
 * group names straight out of an already-redacted payload to render the admin
 * Xero operations panel. Redacting every `name` would blank operational logs and
 * live admin UI to catch a person's name that the composed spellings above catch
 * properly. Every call site that recorded a person-or-family `name` is fixed at
 * source instead — including the Xero contact writers, whose PERSISTED request
 * payload no longer carries the `Name` that Xero's API requires them to SEND.
 */
const SENSITIVE_JSON_KEY_FRAGMENT_LIST = Array.from(
  SENSITIVE_JSON_KEY_FRAGMENTS
);

/**
 * Phone-like digit runs, but only when standalone. The boundaries stop this
 * from matching digits embedded in an alphanumeric identifier (e.g. a cuid
 * such as "cmqdxeu50002101n22w2ivcas", which contains "50002101"). Without
 * them, internal operation/record IDs that happen to hold 8+ consecutive
 * digits were rewritten to "[REDACTED]", corrupting load-bearing IDs stored
 * in persisted payloads (e.g. a requeue's originalOperationId).
 *
 * This rule alone reads the value with UUID-shaped identifiers masked. A Xero
 * id is a UUID, and a hyphen is not an alphanumeric boundary, so a
 * UUID whose first (8) or last (12) segment happened to be all digits - about
 * 2.7% of them - matched as a "phone number" and a stored invoice id came back
 * as "[REDACTED]" (#3535). Only 8-4-4-4-12 hex shapes are masked, and only for
 * this rule: a digit run anywhere else in the value is still redacted, and the
 * email rules see the value unmasked.
 */
const PHONE_LIKE_DIGIT_RUN = /(?<![A-Za-z0-9])\+?[0-9]{8,15}(?![A-Za-z0-9])/;
/**
 * The longest word that is read for an address where text is judged word by
 * word. An address is at most 254 characters, so a longer word is something
 * else: see `isSensitiveWord`.
 */
const MAX_EMAIL_WORD_LENGTH = 320;
/** How far back the name before an `=` is looked for: reading a long line twice is slow. */
const MAX_NAME_LENGTH = 120;
/** How far on a bracket joined on to a value may close: each is read again, and a line can hold many. */
const MAX_JOINED_JSON_LENGTH = 1_000;
/** What Node puts between a name and its value in a Map. */
const ARROW = "=>";
/** What stands between a name and its value, but for a colon. */
const EQUALS = `(?:${ARROW}|=(?!>))`;
/** What stands between a name and its value. */
const SEPARATOR = `(?:${EQUALS}|:)`;
/** The name and `=` or `=>` a line ends with. Read alone: base64 can end in `=` without naming anything. */
const NAME_AT_END = new RegExp(`[?&]?[^?&=#\\s]+\\s*(?:=+|${ARROW})$`);
const EQUALS_AT_END = new RegExp(`${EQUALS}\\s*$`);
const STRIPE_SECRET_VALUE_PATTERN =
  /\b(?:(?:sk|rk)_(?:live|test)_[A-Za-z0-9]+|whsec_[A-Za-z0-9]+|(?:pi|seti|si|cs)_[A-Za-z0-9]+_secret_[A-Za-z0-9]+)\b/g;
/** Parts of a name that make it a credential's. */
const FRAGMENTS = nameAlternatives(CREDENTIAL_KEY_FRAGMENTS);
/** Names that are a credential's as they stand. */
const WHOLE_CREDENTIAL_NAMES = `${CREDENTIAL_NAME_ALTERNATIVES}|${nameAlternatives(CREDENTIAL_KEYS)}|${FRAGMENTS}`;
/**
 * The names whose value is a credential in a sentence: every credential the key
 * lists know. A longer name holding a fragment (`newPassword`) is read once, from its
 * first letter, so a long run of them stays quick; a club's secretary is not a secret.
 * The other keys are left out: `email=[...]` is also how a reply lists what is wrong
 * with a field, and `authorization` and `cookie` are followed by a scheme or by
 * several pairs, not by one value.
 */
const TEXT_CREDENTIAL_NAMES = `(?:${WHOLE_CREDENTIAL_NAMES}|(?<!\\w-+)(?!-)(?=[\\w-]*(?:${FRAGMENTS})(?!ar[iy]))[\\w-]+)`;
/**
 * The word a value starts, which may hold an address: see `markFor`. It stops at a
 * length, or pairs joined by commas would each be read to the end of the line.
 */
const WHOLE_WORD = `\\S{0,${MAX_EMAIL_WORD_LENGTH}}`;
/**
 * The quote that ends a name, as Node prints an object and as JSON is written inside a
 * string. A bracket after such a name is a list of what is wrong with the field, or an
 * object that names its own values, and both stay. JSON's own `"name":` is left to
 * `JSON_TEXT_KEY_VALUE_PATTERN` and `LEFT_BEHIND_PATTERN`.
 */
const NAME_QUOTE = `(?:(?:'|\\\\+["']|"(?=\\s*=))(?!\\s*${SEPARATOR}\\s*[{[]))?`;
/** The header names a scheme follows. */
const AUTHORIZATION_NAME = "(?:proxy-)?authorization";
/** An `Authorization` name and what may stand between it and its scheme. */
const AUTHORIZATION = `${AUTHORIZATION_NAME}["'\\\\]*\\s*${SEPARATOR}[\\s"'\\\\[]*`;
/** The same with its scheme, which the rules for those read wherever it starts. */
const NEXT_AUTHORIZATION = `${AUTHORIZATION}(?:Basic|Bearer)\\s`;
/** The letter of a line break or tab that is written out, as `\n`. */
const BREAK_LETTER = "[nrt]";
/** Where a quote closes a value, and does not open the next one. */
const VALUE_CLOSED = `(?=["'\`\\\\.:)}\\]>/!?]*(?:[\\s,;&|<]|(?<=\\\\)${BREAK_LETTER}|$))`;
/**
 * A quoted value, which may be JSON with its quotes escaped, or hold an escaped quote.
 * A backslash may also be its last character: then it ends at the first quote. Node
 * uses backticks round a value that holds both other quotes.
 */
const QUOTED_VALUE = `(?:"[{[\\s]+\\\\"(?:[^"\\\\]|\\\\.)*"|"(?:[^"\\\\]|\\\\.)*"${VALUE_CLOSED}|'(?:[^'\\\\]|\\\\.)*'${VALUE_CLOSED}|"[^"]*"|'[^']*'|\`[^\`]*\`)`;
/**
 * A value whose own quotes are escaped, because all of it stands inside a string. There
 * a quote or a backslash in the value is escaped twice.
 */
const ESCAPED_QUOTED_VALUE = `(?:\\\\"(?:[^"\\\\]|\\\\\\\\(?:\\\\\\\\|\\\\?[^\\\\]))*\\\\"|\\\\+"[^"\\\\]*\\\\+"|\\\\+'[^'\\\\]*\\\\+')`;
/** A credential's name from inside its quotes. It is no value: what follows it is. */
const NAME_IN_QUOTES = `(?:${AUTHORIZATION_NAME}|${TEXT_CREDENTIAL_NAMES})["'\\\\]+\\s*${SEPARATOR}`;
/**
 * The same after a scheme, for the header alone: a token may hold the word `secret` and
 * stand before a quote and a colon, as in `"token: Bearer <value>": 401`.
 */
const HEADER_IN_QUOTES = `${AUTHORIZATION_NAME}["'\\\\]+\\s*${SEPARATOR}`;
/**
 * A quoted value from its first quote. A name inside it is part of it, but a name alone in
 * its quotes is no value. A quote right after a name and its separator opens a value, so
 * the text before it is not a whole one.
 */
const WHOLE_QUOTED_VALUE = `(?!\\\\*["']${NAME_IN_QUOTES})(?:${QUOTED_VALUE}|${ESCAPED_QUOTED_VALUE})(?<!(?:${WHOLE_CREDENTIAL_NAMES})\\s*${SEPARATOR}\\s*\\\\*["'\`])`;
/** Where a name starts, which may be joined on to a line break written as `\n`. */
const NAME_START = `(?:\\b|(?<=\\\\${BREAK_LETTER}))`;
/**
 * Not a quote and a scheme with no value, before a name that opens a quote or has a scheme.
 * The next value's quote would close the first one, and the name would be lost with it.
 * It stays cautious on purpose: counting quotes would be a reader's job, not one more rule.
 */
const NO_EMPTY_SCHEME = `(?!\\\\*["'\`](?:Basic|Bearer)(?=[\\s\\\\])(?:\\s|\\\\${BREAK_LETTER}|["'\\\\])*(?:${NEXT_AUTHORIZATION}|${TEXT_CREDENTIAL_NAMES}${NAME_QUOTE}\\s*${SEPARATOR}\\s*\\\\*["'\`]))`;
/** A character of text joined on to a value: it stops at the next credential. */
const JOINED_CHAR = `(?:(?!\\b(?:Basic|Bearer)\\s|${NEXT_AUTHORIZATION}|${NAME_START}${TEXT_CREDENTIAL_NAMES}${NAME_QUOTE}\\s*${SEPARATOR})[^,\\s;&])`;
/** Text joined on after a closed quote. It leaves a quote that closes one around it, and the next name with its own opening quote or written break. */
const JOINED_ON = `(?:(?!\\\\?["'\`](?!\\w)|\\\\${BREAK_LETTER}(?:${HEADER_IN_QUOTES}|${TEXT_CREDENTIAL_NAMES}${NAME_QUOTE}\\s*${SEPARATOR})|\\\\?["'\`](?:${HEADER_IN_QUOTES}|${TEXT_CREDENTIAL_NAMES}(?:"\\s*:|${NAME_QUOTE}\\s*${SEPARATOR})))${JOINED_CHAR})*`;
/**
 * After a value in escaped quotes or backticks, where `|`, `<` or a written break joins on
 * more of it. After a plain quote or a bracket those start the next column or line, which
 * stays readable, and so does a closing tag.
 */
const JOINING_MARK = `(?<=\\\\["']|\`)(?=["'\`\\\\]*[|<](?!/)[^\\w\\s,;&]*\\w|\\\\${BREAK_LETTER})`;
const WRITTEN_BREAK_AT_END = new RegExp(`\\\\${BREAK_LETTER}$`);
/**
 * `name=value` or `name: value` in a sentence. Where the value runs on into another
 * credential's name (`secret: password: x`), that one's value goes too, and a scheme
 * joined on is left to the rules for those. `,`, `;`, `&` and a space end an unquoted
 * value, because they are what separates it from the next pair: a password that
 * holds one keeps what follows it. Text joined on to a quoted value goes with it, but
 * for what `VALUE_CLOSED` takes for the end of one and `JOINING_MARK` does not. It is
 * judged with the value to the end of the word, because the quoted part may hold a space.
 * A value that is itself an `Authorization` header is left to the scheme rules too, unless
 * it is quoted whole.
 */
const TOKEN_KEY_VALUE_PATTERN = new RegExp(
  `${NAME_START}(${TEXT_CREDENTIAL_NAMES}${NAME_QUOTE})\\s*(${SEPARATOR})\\s*(?:(${WHOLE_QUOTED_VALUE}${VALUE_CLOSED}(?:${JOINING_MARK}(?=(${WHOLE_WORD}))${JOINED_ON})?)|((?:(?!${WHOLE_QUOTED_VALUE})[^,\\s;&]*?${NAME_START}${TEXT_CREDENTIAL_NAMES}${NAME_QUOTE}\\s*${SEPARATOR}\\s*)*)(?!(?!${WHOLE_QUOTED_VALUE})["'\\\\]*${NEXT_AUTHORIZATION})${NO_EMPTY_SCHEME}(?=(${WHOLE_WORD}))((?:(${QUOTED_VALUE}|${ESCAPED_QUOTED_VALUE})(?=(${WHOLE_WORD}))|[^,\\s;&])${JOINED_CHAR}*))`,
  "gi"
);
/**
 * Names after which a number costs only itself, because a reply uses them as words:
 * "Invalid token: 20261225 in reply". After a longer name, such as `newPassword`, the
 * value still decides for the whole line: see `markFor`. No reply uses the sign-in
 * header's name as a word. A name in quotes or after a line break written as `\n`, an
 * arrow and an escaped quote are how data is printed, not a sentence, and a password may
 * go on after a quote it holds, so there too the value decides.
 */
const SENTENCE_NAME_PATTERN = new RegExp(
  `\\b(?:${CREDENTIAL_NAME_ALTERNATIVES}|${nameAlternatives(CREDENTIAL_KEYS.filter((name) => name !== "x_mcp_principal"))}|password)$`,
  "i"
);
/**
 * What stands in for a hidden address: see `markFor`. It starts and ends as no word
 * does, or a `Bearer` joined on to it would not be read as one.
 */
const HIDDEN_ADDRESS = "<hidden@address.invalid>";
/** A character of an unquoted value. */
const VALUE_CHAR = `[^\\s,;&"'\\\\]`;
/** Where another credential starts, which a rule of its own reads. */
const NEXT_CREDENTIAL = `\\b(?:(?:${WHOLE_CREDENTIAL_NAMES})\\s*${SEPARATOR}|${AUTHORIZATION}|(?:Basic|Bearer)\\s)`;
/**
 * A name on the line after a scheme that has no value, as in `Bearer \n<name>`. The break
 * may be written out: the quotes before a value take its backslash, so its letter is next.
 */
const NAME_ON_NEXT_LINE = `(?:(?<=\\\\)${BREAK_LETTER}(?:\\\\${BREAK_LETTER})*|(?<=\\n["'\\\\]*))["'\\\\]*(?:${AUTHORIZATION}|${TEXT_CREDENTIAL_NAMES}${NAME_QUOTE}\\s*${SEPARATOR})`;
/**
 * Quotes and backslashes inside a value, with a letter or digit after them. Before
 * another `Authorization` and its scheme, or in a written `\n`, they end it instead.
 */
const INNER_QUOTES = `["'\\\\]+(?<!\\\\(?=${BREAK_LETTER}))(?=\\w)(?![\\w-]*${NEXT_AUTHORIZATION})`;
/** An unquoted value after a scheme. It stops where another scheme, or its header, starts. */
const SCHEME_VALUE = `(?:(?!\\b(?:(?:Basic|Bearer)\\s|${NEXT_AUTHORIZATION}))${VALUE_CHAR}|${INNER_QUOTES})+`;
/** Where another credential starts after a mark that no token holds: a longer name counts too. */
const NEXT_NAME = `(?<![\\w.~+/-])${TEXT_CREDENTIAL_NAMES}\\s*${SEPARATOR}`;
/** JSON after a scheme is a provider's reply (`401 token: Bearer {"Message":...}`). */
const NOT_JSON = `(?![{[]+(?:["'\\\\\\s]|$))`;
/** One word added to a quoted phrase with `+`, which may end in base64's `=`. `JOINED_ON` leaves the next name. */
const ADDED_WORD = `\\+(?=[^\\s,;&:="'\`\\\\]+=*(?![^\\s,;&]))${JOINED_ON}`;
/**
 * A phrase in quotes, read from inside them, and what `+` adds to it. One ending in `:` or
 * `=` is the text between two.
 */
const QUOTED_PHRASE = ['"', "'"]
  .map((mark) => `(?<=${mark})[^${mark}\\n\\\\]*[^${mark}\\s:=\\\\](?=\\\\?${mark}(?!\\w))(?:\\\\?${mark}${ADDED_WORD})?`)
  .join("|");
/**
 * `token: Bearer <value>`. This runs first because the pattern above would hide
 * the word `Bearer` alone and leave the value standing. The name says that a
 * credential follows, so the value may be a quoted phrase, or hold any character but
 * the ones that end a value in `TOKEN_KEY_VALUE_PATTERN`; a quote or backslash ends
 * it too as `INNER_QUOTES` says. It stops where another credential starts.
 * A word may be joined on in front, as in `token: (Bearer <value>)`, or the value may
 * be a whole `Authorization` header. The last group is the whole word, and the one before
 * it is what follows a phrase in its word: either may hold an address.
 */
const SCHEME_VALUE_PATTERN = new RegExp(
  `(${NAME_START}${TEXT_CREDENTIAL_NAMES}${NAME_QUOTE}\\s*${SEPARATOR}\\s*(?:["'\\\\]*${AUTHORIZATION})?[^\\s,;&:=]*?\\b(?:Basic|Bearer)\\s+["'\\\\]*)(?!${HEADER_IN_QUOTES})(?:(${QUOTED_PHRASE})(?=(${WHOLE_WORD}))|(?=${VALUE_CHAR})(?!${NEXT_CREDENTIAL}|${NAME_ON_NEXT_LINE})${NOT_JSON}(?=(\\S+))${SCHEME_VALUE}?(?=${NEXT_CREDENTIAL}|${NEXT_NAME}|(?!${VALUE_CHAR}|${INNER_QUOTES})))`,
  "gi"
);
/**
 * A credential's name and `=` or `=>` before JSON, or a value that JSON is joined on
 * to, as in `password: abc[1, 2]`. `redactJsonStringCandidate` says why not a colon alone.
 */
const JSON_CREDENTIAL_PATTERN = new RegExp(
  `${NAME_START}${TEXT_CREDENTIAL_NAMES}\\s*(?:${EQUALS}\\s*|${SEPARATOR}\\s*[^,\\s;&:="'{[]+)(?=${JSON_START.source})`,
  "gi"
);
/**
 * `Basic <value>` or `Bearer <value>`, with an `Authorization` name in front of it
 * when there is one. `redactSchemeValues` decides which of these is a credential.
 * An `Authorization` after a written `\n` is the next line's own header, not a value.
 */
const schemeValuePattern = (scheme: string) =>
  new RegExp(
    `(${AUTHORIZATION}|\\b)(${scheme}\\s+["'\\\\]*)(?!${HEADER_IN_QUOTES}|(?<=\\\\)${BREAK_LETTER}(?:\\\\${BREAK_LETTER})*["'\\\\]*${NEXT_AUTHORIZATION})${NOT_JSON}(${QUOTED_PHRASE}|(?=${VALUE_CHAR})${SCHEME_VALUE})(?=(${WHOLE_WORD}))`,
    "gi"
  );
/** A scheme whose value is on the next line, with an `Authorization` name when there is one. */
const SCHEME_AT_END = new RegExp(`(?:${AUTHORIZATION}|\\b)(?:Basic|Bearer)\\s*$`, "i");
const BASIC_VALUE_PATTERN = schemeValuePattern("Basic");
const BEARER_VALUE_PATTERN = schemeValuePattern("Bearer");
/**
 * `Bearer <token>`. In `Bearer Basic <value>` the second scheme is no token: the rule for
 * it reads the value, and a header after it is no token either. In `Bearer Bearer <value>`
 * a number still decides for the whole line.
 */
const BEARER_TOKEN_PATTERN = new RegExp(
  `\\b(Bearer\\s+)?Bearer\\s+(?!${NEXT_AUTHORIZATION}|(?:Basic|Bearer)\\s)([A-Za-z0-9\\-._~+/]+=*)\\b`,
  "gi"
);
/** A key as JSON text writes it. */
const JSON_NAME = "[\\w.-]{1,120}";
/**
 * A name the rules above do not read: one that fills its double quotes before a colon, one
 * they hid in quotes after a scheme, before a value in quotes, and one they hid as the end
 * of a value, before `=` and a scheme. In `curl "Authorization: Basic password-V2": 401` a
 * word only ends the quotes, so it is no name.
 */
const NAME_LEFT_BEHIND = `"${TEXT_CREDENTIAL_NAMES}"\\s*:|(?<=${MARK}\\s+\\\\*["'])${MARK}\\\\*["']\\s*${SEPARATOR}(?=\\s*\\\\*["'\`])|${MARK}\\s*=(?=\\s*(?:Basic|Bearer)\\s)`;
/** Its value: in quotes, in double quotes up to the next name or with no closing one, or up to where a word ends. */
const VALUE_LEFT_BEHIND = `(?:"(?:[^"\\\\]|\\\\.)*(?:(?="${JSON_NAME}"\\s*${SEPARATOR})|")|"[^\\n]*|(?:${QUOTED_VALUE}|${ESCAPED_QUOTED_VALUE})${VALUE_CLOSED}(?:${JOINING_MARK}${JOINED_ON})?|(?=[^,\\s;&])(?:${QUOTED_VALUE}|${ESCAPED_QUOTED_VALUE})?[^,\\s;&]*)`;
/**
 * The two together, and the rest of the word, which may hold an address. Where the value
 * ends in a scheme, what follows that goes too. An object or a list is a reply about the
 * name. This runs on what the other rules leave, so it undoes nothing they hid.
 */
const LEFT_BEHIND_PATTERN = new RegExp(
  `(${NAME_LEFT_BEHIND})\\s*(?![{[]|"${MARK}")(${VALUE_LEFT_BEHIND}(?:(?<=\\b(?:Basic|Bearer))\\s+${NOT_JSON}${VALUE_LEFT_BEHIND})*)(?=(${WHOLE_WORD}))`,
  "gi"
);
/** `membership`, `Oil`, `ACCESS`: a word, though its letters are base64 too. */
const PLAIN_WORD = /^[A-Z]*[a-z]*$/;
/**
 * Any `key=value` pair in a query string, so the KEY can be tested against the
 * same denylist the object walk uses instead of against a hand-maintained list
 * of token names. This is what closes the URL half of the query-parameter leak:
 * the admin audit-log page puts `memberName` and `memberEmail` into the address
 * bar, and all three Sentry surfaces send `event.request.url` through
 * `redactSensitiveText`.
 */
const QUERY_PARAM_PATTERN = /([?&])([^?&=#\s]+)=([^&#\s]*)/g;
/**
 * A `"key": "value"` pair in text that LOOKS like JSON but does not parse — a
 * truncated provider error, say. The key is tested against `isSensitiveJsonKey`
 * rather than against a second, hand-written alternation of key names. The
 * previous alternation was that second list, and it had drifted: it never knew
 * about `passwordHash` or `memberName`, so the text path was quietly weaker. There is now
 * one list. A quote that ends a value and opens the next such key is put back for a second pass.
 */
const JSON_TEXT_KEY_VALUE_PATTERN = new RegExp(
  `("?)(${JSON_NAME})\\1\\s*:\\s*"(?:[^"\\\\]|\\\\.)*"(?=(?:(${JSON_NAME})"\\s*${SEPARATOR})?)`,
  "g"
);

function normalizeJsonKey(key: string) {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function isSensitiveJsonKey(key: string) {
  const normalizedKey = normalizeJsonKey(key);

  // Fragment matches may redact noisy keys like emailedAt, which is acceptable to avoid leaking PII or Stripe IDs.
  return (
    SENSITIVE_JSON_KEYS.has(normalizedKey) ||
    SENSITIVE_JSON_KEY_FRAGMENT_LIST.some((sensitiveFragment) =>
      normalizedKey.includes(sensitiveFragment)
    )
  );
}

/**
 * THE NAME/VALUE PAIR (#2940). `value` beside `key` is redacted; `value`
 * anywhere else is left alone.
 *
 * The credential routes post `{ key, value, version }`, so a signing key's
 * plaintext arrives under `value` — which neither list above reached, because
 * the fragments match key NAMES. Sentry sends `event.request.data` through this
 * module, and on the MiroTalk credential route two gates sit outside the
 * handler's own try/catch, so an unhandled throw can capture that body.
 *
 * NOT an exact `"value"` denylist entry, which is the shorter and stronger fix.
 * `value` is not a credential name, it is the second half of a name/value pair,
 * and this tree writes that pair with a `label` far more often than with a
 * `key`: `booking-money-lines.ts` builds dozens of `{ label, value }` rows
 * carrying money and date ranges, `audit-query.ts` builds `{ label, value }`
 * option lists. A denylist entry blanks every one in every log line and in the
 * admin Xero panels, to catch a shape that can be identified precisely — and a
 * redactor that blinds the diagnostics has a security cost of its own.
 *
 * The pair is the right test because in `{ key, value }` the meaning of the
 * value is decided by DATA rather than by schema, so this module cannot judge it
 * and must assume the worst; everywhere else `value` means what the surrounding
 * code chose. The `key` survives, so a settings echo still says WHICH setting.
 *
 * STATED LIMIT: it needs both keys in one object, so it reads a parsed body
 * (including one parsed out of a string) but not the flat `"key":"…"` text
 * fallback, which fires only when a body is too mangled to parse and has no
 * sibling context. `password` and `secret` remain fragments there.
 */
const PAIR_NAME_KEY = "key";
const PAIR_VALUE_KEY = "value";

/** The `value` half of a `{ key, value }` pair, both halves normalised. */
function isNameValuePairSecret(
  normalizedKey: string,
  normalizedSiblingKeys: ReadonlySet<string>
) {
  return (
    normalizedKey === PAIR_VALUE_KEY && normalizedSiblingKeys.has(PAIR_NAME_KEY)
  );
}

function normalizedKeySet(keys: readonly string[]): ReadonlySet<string> {
  return new Set(keys.map(normalizeJsonKey));
}

/**
 * Query-string keys are the JSON denylist PLUS the generic OAuth/callback names.
 *
 * The union matters in both directions. `code` and `state` are meaningless as
 * JSON keys — a `code` is usually an error code and a `state` a booking state,
 * and blanking those in every logged object would be pure loss — so they belong
 * only to the query context, which is why this extra set exists at all. But the
 * previous code checked ONLY that extra set, which meant a query parameter
 * skipped the person/credential denylist entirely: `memberName=Jane Doe`
 * survived verbatim into Sentry from the admin audit-log page.
 */
function isSensitiveQueryKey(key: string) {
  return isSensitiveJsonKey(key) || isTokenQueryKey(key);
}

function hasPhoneLikeDigits(value: string) {
  return PHONE_LIKE_DIGIT_RUN.test(value.replace(UUID_SHAPE, "uuid"));
}

function isSensitiveStringValue(value: string) {
  return (
    (EMAIL_AT_SIGN.test(value) &&
      EMAIL_ADDRESS_VALUE_PATTERNS.some((pattern) => pattern.test(value))) ||
    hasPhoneLikeDigits(value)
  );
}

/**
 * `isSensitiveStringValue` for one word. No pattern there matches across a
 * space, so judging each word finds what judging the whole text would. A word
 * over `MAX_EMAIL_WORD_LENGTH` that holds an at sign counts as sensitive too,
 * whatever stands around the sign.
 */
function isSensitiveWord(word: string) {
  return (
    (word.length > MAX_EMAIL_WORD_LENGTH && EMAIL_AT_SIGN.test(word)) ||
    isSensitiveStringValue(word)
  );
}

/**
 * Mutable state carried through one top-level redaction.
 *
 * `rendered` is swapped and restored around the hop into a parsed JSON string
 * rather than copied, so an ordinary walk allocates nothing beyond its output.
 */
type MemoisedSubtree = {
  result: unknown;
  /** Entries this subtree emits, so a memo hit costs the budget what it costs. */
  entries: number;
};

type RedactionContext = {
  maxDepth: number;
  maxEntries: number;
  /** See `RedactionOptions`. */
  blankTextBeforeJson: boolean;
  /**
   * Set inside the JSON of a line that was redacted before. The walk then also
   * hides what only the text rules did there: phone-like numbers, and secrets
   * in keys.
   */
  readAsText: boolean;
  entries: number;
  ancestors: WeakSet<object>;
  rendered: Map<object, Map<number, MemoisedSubtree>>;
  circularHits: number;
};

/** What a caller may ask of the log path. */
type RedactionOptions = {
  /**
   * An email address or phone-like number in the text before JSON blanks all of
   * that text, not only the word holding it. For Sentry: the words around an
   * address can name its owner. The whole line goes when that text holds a secret
   * too, or when a line that was redacted before still holds one in either half.
   * A stored failure message keeps its sentence: it says why Xero refused.
   */
  blankTextBeforeJson?: boolean;
};

function createContext(
  maxDepth: number,
  maxEntries: number,
  { blankTextBeforeJson = false }: RedactionOptions = {}
): RedactionContext {
  return {
    maxDepth,
    maxEntries,
    blankTextBeforeJson,
    readAsText: false,
    entries: 0,
    ancestors: new WeakSet<object>(),
    rendered: new Map<object, Map<number, MemoisedSubtree>>(),
    circularHits: 0,
  };
}

function createLogContext(options?: RedactionOptions): RedactionContext {
  return createContext(
    MAX_LOG_REDACTION_DEPTH,
    MAX_LOG_REDACTION_ENTRIES,
    options
  );
}

function createRecordContext(): RedactionContext {
  return createContext(MAX_RECORD_REDACTION_DEPTH, Number.POSITIVE_INFINITY);
}

function redactSensitiveQueryString(value: string): string {
  return value.replace(
    QUERY_PARAM_PATTERN,
    (match, separator: string, rawKey: string) => {
      let key = rawKey;
      try {
        key = decodeURIComponent(rawKey);
      } catch {
        // A malformed escape sequence; test the raw spelling instead.
      }
      return isSensitiveQueryKey(key)
        ? `${separator}${rawKey}=${REDACTED_SECRET}`
        : match;
    }
  );
}

function redactJsonStringCandidate(
  value: string,
  ctx: RedactionContext
): string | null {
  const trimmed = value.trim();
  const firstBraceIndex = trimmed.search(JSON_START);

  if (firstBraceIndex === -1) {
    return null;
  }

  const jsonCandidate = trimmed.slice(firstBraceIndex);

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonCandidate);
  } catch {
    return null;
  }

  // The parsed document restarts the depth budget at ZERO. It used to inherit
  // the outer depth, on the theory that resetting would leave the mutual
  // recursion between text and object redaction unbounded. That theory is
  // wrong, and inheriting cost something real.
  //
  // WHY IT TERMINATES. To continue the chain, each level must be a JSON
  // document containing a STRING that is itself a JSON document — and a JSON
  // string is delimited by quotes, which the next level up has to escape. So the
  // escaping at least doubles per level, and the chain hits the maximum string
  // length long before anything else: measured, building level 26 throws
  // "Invalid string length" at construction. Within each parsed document the
  // depth cap still applies, and `ctx.entries` is deliberately NOT reset, so the
  // shared output budget bounds the total work across every hop. A hop counter
  // was tried here and removed: it bounded nothing that was not already bounded,
  // and by refusing to parse the innermost document it left values there
  // redacted only by the weaker text-shaped rules.
  //
  // WHAT INHERITING COST. On the live path (`xero-operation-outbox.ts`), a Xero
  // 400 whose message carries a validation document rendered as
  // `"ValidationErrors":["[TRUNCATED]"]` — the sentence saying why Xero refused
  // the invoice, deleted, in the record kept to explain the failure.
  //
  // The memo IS reset, because a memoised subtree is only sound within the
  // document whose depths it was rendered at. `ancestors` is shared: a freshly
  // parsed document cannot contain an outer object, so sharing costs nothing and
  // keeps one guard.
  const outerRendered = ctx.rendered;
  const outerReadAsText = ctx.readAsText;
  const before = trimmed.slice(0, firstBraceIndex);
  ctx.rendered = new Map<object, Map<number, MemoisedSubtree>>();
  ctx.readAsText ||= before.includes(REDACTED_SECRET);
  try {
    // Judged whole, like text without JSON: the words around what is left go too.
    if (
      ctx.blankTextBeforeJson &&
      ctx.readAsText &&
      isSensitiveStringValue(redactSecretsInText(trimmed, false))
    ) {
      return REDACTED_SECRET;
    }
    const text = redactSecretsInText(before);
    const kept = maskSensitiveWords(text);
    let json = JSON.stringify(redactSensitiveJsonValue(parsed, 0, ctx));
    // `token=["x"]`: the text rules hide the start of what a credential names. In
    // a line not redacted before, that takes an `=`. A colon or `Bearer` can end a
    // sentence there ("Unexpected token: {...}", "Invalid client_secret: {...}",
    // "401 Bearer {...}"), and the provider's reply after it says what went wrong.
    // A sensitive JSON key (`"email": [...]`) hides nothing here, because that is
    // also how a reply lists what is wrong with a field: the walk above judges
    // what such a list holds. `password=abc[1]`: a bracket the text rules would
    // read as more of the value goes with it, and the mark in the text says so.
    const name = NAME_AT_END.exec(before.trimEnd().slice(-MAX_NAME_LENGTH))?.[0];
    if (
      (name && hidesWhatFollows(name)) ||
      (ctx.readAsText && hidesWhatFollows(before, text))
    ) {
      json = JSON.stringify(REDACTED_SECRET);
    } else if (kept.endsWith(REDACTED_SECRET) && hidesWhatFollows(before, text, "[")) {
      json = "";
    }
    if (!ctx.blankTextBeforeJson || kept === text) return kept + json;
    return text === before ? REDACTED_SECRET + json : REDACTED_SECRET;
  } catch {
    return null;
  } finally {
    ctx.rendered = outerRendered;
    ctx.readAsText = outerReadAsText;
  }
}

/**
 * Every secret an ADDRESS carries, in its path or its query, blanked out
 * wherever in `value` the address stands.
 * `redactSecretsInText` starts with this. A Sentry Replay recording stops here,
 * because the rest judges whole log lines: one run of digits would blank a
 * page's entire stylesheet.
 */
export function redactAddressSecrets(value: string): string {
  return redactTokenQueries(
    redactTokenPaths(redactSensitiveQueryString(value), REDACTED_SECRET),
    REDACTED_SECRET
  );
}

/**
 * What replaces a credential. One that holds an address or a number leaves an
 * address behind, so that the rest of the line is still judged by it. The rules
 * that judge a line or a word replace it: it never reaches the output. `word` starts
 * where the credential does and may run on past its end, as an address with a comma in
 * it does: hiding a part of one would keep the rest from being judged.
 */
function markFor(credential: string, word = ""): string {
  return isSensitiveStringValue(word.length > credential.length ? word : credential) ? HIDDEN_ADDRESS : REDACTED_SECRET;
}

/** Whether `value` is base64 for `user:password`, the only thing Basic carries. */
function isBasicCredential(value: string): boolean {
  const base64 = /^[A-Za-z0-9+/]*/.exec(value)![0];
  if (PLAIN_WORD.test(base64)) return false;
  // One left-over character holds no byte, and `atob` refuses it.
  const whole = base64.length % 4 === 1 ? base64.slice(0, -1) : base64;
  return atob(whole).includes(":");
}

/**
 * Whether `value` is a token rather than a word a sentence quotes: `Bearer "reason"`
 * and `Bearer "invalid_token"` say what went wrong. A real token holds only letters,
 * digits and a few marks, with a digit or a capital inside it, and one made only of
 * plain words cannot be told from them.
 */
function isBearerCredential(value: string): boolean {
  return (
    /^[\w.~+/-]+=*$/.test(value) &&
    !value.split(/[._~+/=-]/).every((word) => PLAIN_WORD.test(word))
  );
}

/**
 * Blanks an authorisation value: whatever follows an `Authorization` name, and
 * anywhere else only what `isCredential` says is one, because "Basic membership"
 * is an ordinary phrase.
 */
function redactSchemeValues(
  text: string,
  pattern: RegExp,
  isCredential: (value: string) => boolean
): string {
  return text.replace(pattern, (_match, name: string, scheme: string, value: string, after: string) => {
    if (name || isCredential(value)) return `${name}${scheme}${markFor(value + after)}`;
    // `Bearer "<value> has expired"`: the first word of a quoted phrase. The phrase may
    // hold another authorisation, so it is read again. It holds none of the quotes round
    // it, and there are two kinds of quote, so this goes no more than two phrases deep.
    const word = /^[^\s,;:"'\\]*/.exec(value)![0];
    const hidden = isCredential(word) ? markFor(word) : "";
    const left = hidden ? value.slice(word.length) : value;
    return `${scheme}${hidden}${redactSchemeValues(left, pattern, isCredential)}`;
  });
}

/** Whether the text rules, which leave `redacted` of `text`, hide `next` after it. */
function hidesWhatFollows(
  text: string,
  redacted = redactSecretsInText(text),
  next = "x"
): boolean {
  return redactSecretsInText(`${text}${next}`) !== `${redacted}${next}`;
}

/** Where the JSON that opens at `start` closes, or -1 when that is not before `limit`. */
function endOfJsonValue(text: string, start: number, limit: number): number {
  let depth = 0;
  let inString = false;
  for (let index = start; index < limit; index += 1) {
    const char = text[index];
    if (char === "\\") index += 1;
    else if (char === '"') inString = !inString;
    else if (inString) continue;
    else if (char === "{" || char === "[") depth += 1;
    else if ((char === "}" || char === "]") && --depth === 0) return index + 1;
  }
  return -1;
}

/**
 * `password={...}` in a line whose JSON does not run cleanly to its end, so that
 * `redactJsonStringCandidate` reads none of it: the JSON is hidden whole. JSON cut
 * short ends with its line, so that a stack trace after it stays. After the first
 * of those the rest are read one line at a time, or many would each read to the end.
 * A scheme that ends the line stays, because its value is on the next one.
 * A bracket joined on to a value (`password=ab[c was refused`) may be a character of
 * it, so one that does not close soon on its line is left to end with its word.
 */
function redactJsonCredentials(text: string): string {
  let redacted = "";
  let end = 0;
  let lineEnd = -1;
  let cutShort = false;
  for (const match of text.matchAll(JSON_CREDENTIAL_PATTERN)) {
    if (match.index < end) continue;
    const start = match.index + match[0].length;
    if (lineEnd < start) {
      const lineBreak = text.indexOf("\n", start);
      lineEnd = lineBreak === -1 ? text.length : lineBreak;
    }
    const joinedOn = !EQUALS_AT_END.test(match[0]);
    const limit = joinedOn
      ? Math.min(lineEnd, start + MAX_JOINED_JSON_LENGTH)
      : cutShort ? lineEnd : text.length;
    let jsonEnd = endOfJsonValue(text, start, limit);
    if (jsonEnd === -1) {
      if (joinedOn) continue;
      cutShort = true;
      const lastWords = text.slice(Math.max(start, lineEnd - MAX_NAME_LENGTH), lineEnd);
      jsonEnd = lineEnd - (SCHEME_AT_END.exec(lastWords)?.[0].length ?? 0);
    }
    redacted += text.slice(end, start) + REDACTED_SECRET;
    end = jsonEnd;
    // A space keeps what is joined on to the JSON for the other rules to read.
    // Without one in the JSON, `TOKEN_KEY_VALUE_PATTERN` hides both as one value.
    if (/[,\s;&]/.test(text.slice(start, end)) && /[^,\s;&]/.test(text.charAt(end))) {
      redacted += " ";
    }
  }
  return redacted + text.slice(end);
}

/** Every rule that blanks a secret where it stands and keeps the text around it. */
function redactSecretsInText(value: string, hideJson = true): string {
  const pairs = redactAddressSecrets(value).replace(
    JSON_TEXT_KEY_VALUE_PATTERN,
    (match, quote: string, key: string) =>
      isSensitiveJsonKey(key)
        ? `${quote}${key}${quote}:"${REDACTED_SECRET}"`
        : match
  );
  const redacted = (hideJson ? redactJsonCredentials(pairs) : pairs)
    .replace(
      SCHEME_VALUE_PATTERN,
      (_match, name: string, phrase = "", after = "", word = "") => `${name}${markFor(phrase ? phrase + after : word)}`
    )
    .replace(
      TOKEN_KEY_VALUE_PATTERN,
      (_match, name: string, separator: string, quoted = "", joined = "", next = "", word = "", rest = "", start = "", tail = "", at = 0, text = "") => {
        const afterWrittenBreak = WRITTEN_BREAK_AT_END.test(text.slice(Math.max(at - 2, 0), at));
        const inSentence =
          !next && !tail && !afterWrittenBreak && separator !== ARROW && !/\\["']/.test(quoted || rest) && SENTENCE_NAME_PATTERN.test(name);
        if (isSensitiveStringValue(joined || (tail && start + tail))) return `${name}${separator}${HIDDEN_ADDRESS}`;
        return `${name}${separator}${inSentence ? REDACTED_SECRET : markFor(quoted || next + rest, quoted ? "" : next + word)}`;
      }
    )
    .replace(STRIPE_SECRET_VALUE_PATTERN, REDACTED_SECRET)
    .replace(
      BEARER_TOKEN_PATTERN,
      (_match, first = "", value: string) => `${first}Bearer ${first ? markFor(value) : REDACTED_SECRET}`
    );
  return redactSchemeValues(
    redactSchemeValues(redacted, BASIC_VALUE_PATTERN, isBasicCredential),
    BEARER_VALUE_PATTERN,
    isBearerCredential
  )
    .replace(LEFT_BEHIND_PATTERN, (_match, name: string, value: string, after: string) => `${name}${markFor(value + after)}`)
    // Last, because a quote put back sooner changes what the rules above read as quoted.
    .replace(JSON_TEXT_KEY_VALUE_PATTERN, (match, _quote: string, _key: string, next?: string) =>
      next && isSensitiveJsonKey(next) ? `${match}"` : match
    );
}

/**
 * The whole-value rules, for the text before JSON: an email address or a
 * phone-like number costs the word holding it, not everything.
 */
function maskSensitiveWords(text: string): string {
  return text.replace(/\S+/g, (word) =>
    isSensitiveWord(word) ? REDACTED_SECRET : word
  );
}

function redactSensitiveTextValue(
  value: string,
  ctx: RedactionContext
): string {
  const redactedJsonCandidate = redactJsonStringCandidate(value, ctx);
  if (redactedJsonCandidate) {
    return redactedJsonCandidate;
  }

  const redactedValue = redactSecretsInText(value);
  // An address or number in JSON that was hidden still costs the whole line. That
  // is read word by word, so that a long word with an at sign counts too.
  return isSensitiveStringValue(redactedValue) ||
    (value.search(JSON_CREDENTIAL_PATTERN) !== -1 &&
      redactSecretsInText(value, false).split(/\s+/).some(isSensitiveWord))
    ? REDACTED_SECRET
    : redactedValue;
}

/**
 * An `Error`, rendered so that the parts a log exists to carry survive.
 *
 * `{name, message, stack}` alone dropped three things that ARE the diagnostic:
 * `cause`, whatever the thrower attached as own enumerable properties (for a
 * `PrismaClientKnownRequestError` that is `code` and `meta` — the whole reason
 * the error is actionable), and `AggregateError.errors`. `cause` and `errors`
 * are non-enumerable own properties, so neither appears in `Object.keys` and
 * each has to be asked for by name.
 *
 * This runs BEFORE the depth check, so an error that happens to sit deep in a
 * payload still reports its message. Only the recursive parts are bounded, and
 * when they are cut they say so.
 */
function redactError(
  value: Error,
  depth: number,
  ctx: RedactionContext
): unknown {
  if (ctx.ancestors.has(value)) {
    ctx.circularHits += 1;
    return CIRCULAR_REFERENCE;
  }

  ctx.ancestors.add(value);
  try {
    const result: Record<string, unknown> = {
      name: value.name,
      message: redactSensitiveTextValue(String(value.message ?? ""), ctx),
    };
    if (value.stack) {
      result.stack = redactSensitiveTextValue(value.stack, ctx);
    }

    const canRecurse = depth < ctx.maxDepth;

    let ownKeys: string[] = [];
    try {
      ownKeys = Object.keys(value);
    } catch {
      result.ownProperties = UNREADABLE_VALUE;
    }

    // The pair rule applies to an error's own properties too: a thrower that
    // attaches the request body it choked on attaches `{ key, value }` with it.
    const normalizedOwnKeys = normalizedKeySet(ownKeys);

    for (const key of ownKeys) {
      if (
        key === "name" ||
        key === "message" ||
        key === "stack" ||
        key === "cause"
      ) {
        continue;
      }
      if (
        isSensitiveJsonKey(key) ||
        isNameValuePairSecret(normalizeJsonKey(key), normalizedOwnKeys)
      ) {
        result[key] = REDACTED_SECRET;
        continue;
      }
      if (!canRecurse) {
        result[key] = TRUNCATED_BRANCH;
        continue;
      }
      try {
        result[key] = redactSensitiveJsonValue(
          (value as unknown as Record<string, unknown>)[key],
          depth + 1,
          ctx
        );
      } catch {
        result[key] = UNREADABLE_VALUE;
      }
    }

    const cause = (value as { cause?: unknown }).cause;
    if (cause !== undefined) {
      result.cause = canRecurse
        ? redactSensitiveJsonValue(cause, depth + 1, ctx)
        : TRUNCATED_BRANCH;
    }

    const aggregated = (value as { errors?: unknown }).errors;
    if (Array.isArray(aggregated)) {
      result.errors = canRecurse
        ? redactSensitiveJsonValue(aggregated, depth + 1, ctx)
        : TRUNCATED_BRANCH;
    }

    return result;
  } finally {
    ctx.ancestors.delete(value);
  }
}

function redactMapEntries(
  value: Map<unknown, unknown>,
  depth: number,
  ctx: RedactionContext
): unknown {
  const entries: unknown[] = [];
  ctx.entries += value.size;
  for (const [entryKey, entryValue] of value.entries()) {
    const redactedKey = redactSensitiveJsonValue(entryKey, depth + 1, ctx);
    const redactedValue =
      typeof entryKey === "string" && isSensitiveJsonKey(entryKey)
        ? REDACTED_SECRET
        : redactSensitiveJsonValue(entryValue, depth + 1, ctx);
    entries.push([redactedKey, redactedValue]);
  }
  return { _type: "Map", size: value.size, entries };
}

function redactPlainObject(
  value: object,
  depth: number,
  ctx: RedactionContext
): unknown {
  let keys: string[];
  try {
    keys = Object.keys(value);
  } catch {
    // A Proxy whose `ownKeys` trap throws. Pino calls the log formatter with no
    // try/catch of its own, so anything that escapes here takes the process down
    // — the exact failure this module exists to prevent.
    return UNREADABLE_VALUE;
  }

  ctx.entries += keys.length;
  const normalizedKeys = normalizedKeySet(keys);
  const result: Record<string, unknown> = {};
  for (const key of keys) {
    const shownKey = ctx.readAsText
      ? maskSensitiveWords(redactSecretsInText(key))
      : key;
    if (
      isSensitiveJsonKey(key) ||
      isNameValuePairSecret(normalizeJsonKey(key), normalizedKeys)
    ) {
      result[shownKey] = REDACTED_SECRET;
      continue;
    }
    let entryValue: unknown;
    try {
      entryValue = (value as Record<string, unknown>)[key];
    } catch {
      // A throwing getter.
      result[shownKey] = UNREADABLE_VALUE;
      continue;
    }
    result[shownKey] = redactSensitiveJsonValue(entryValue, depth + 1, ctx);
  }
  return result;
}

function redactSensitiveJsonValue(
  value: unknown,
  depth: number,
  ctx: RedactionContext
): unknown {
  if (value instanceof Date) {
    // `toISOString` throws RangeError on an invalid date, which inside pino's
    // formatter is a process-level crash rather than a bad log line.
    return Number.isNaN(value.getTime()) ? "Invalid Date" : value.toISOString();
  }

  if (typeof value === "bigint") {
    return value.toString();
  }

  if (typeof value === "string") {
    return redactSensitiveTextValue(value, ctx);
  }

  if (
    ctx.readAsText &&
    typeof value === "number" &&
    hasPhoneLikeDigits(String(value))
  ) {
    return REDACTED_SECRET;
  }

  // Everything that is not an object or array leaves here, so the depth cap
  // below never truncates a scalar — only the structure wrapped around one.
  if (!value || typeof value !== "object") {
    return value;
  }

  if (value instanceof Error) {
    return redactError(value, depth, ctx);
  }

  if (depth >= ctx.maxDepth || ctx.entries >= ctx.maxEntries) {
    return TRUNCATED_BRANCH;
  }

  if (ctx.ancestors.has(value)) {
    ctx.circularHits += 1;
    return CIRCULAR_REFERENCE;
  }

  const memoisedByDepth = ctx.rendered.get(value);
  const memoised = memoisedByDepth?.get(depth);
  if (memoised) {
    // A memo hit saves the WALK but not the bytes: JSON has no syntax for a
    // reference, so this subtree is serialised again in full. It therefore
    // costs the budget exactly what rendering it cost.
    ctx.entries += memoised.entries;
    return memoised.result;
  }

  const circularHitsBefore = ctx.circularHits;
  const entriesBefore = ctx.entries;
  ctx.ancestors.add(value);
  let result: unknown;
  try {
    if (Array.isArray(value)) {
      ctx.entries += value.length;
      result = value.map((entry) =>
        redactSensitiveJsonValue(entry, depth + 1, ctx)
      );
    } else if (value instanceof Map) {
      result = redactMapEntries(value, depth, ctx);
    } else if (value instanceof Set) {
      ctx.entries += value.size;
      result = {
        _type: "Set",
        size: value.size,
        values: Array.from(value, (entry) =>
          redactSensitiveJsonValue(entry, depth + 1, ctx)
        ),
      };
    } else {
      result = redactPlainObject(value, depth, ctx);
    }
  } finally {
    // Removed on the way out so the guard describes the ANCESTOR PATH, not
    // every object visited: two siblings pointing at one shared object are not
    // a cycle and must both render. See MAX_LOG_REDACTION_DEPTH above.
    ctx.ancestors.delete(value);
  }

  // Only a rendering that never consulted the ancestor set is path-independent
  // and therefore safe to reuse. A subtree containing "[Circular]" means
  // something different depending on where it was reached from.
  if (ctx.circularHits === circularHitsBefore) {
    const byDepth = memoisedByDepth ?? new Map<number, MemoisedSubtree>();
    if (!memoisedByDepth) {
      ctx.rendered.set(value, byDepth);
    }
    byDepth.set(depth, { result, entries: ctx.entries - entriesBefore });
  }

  return result;
}

/**
 * Never throw out of a redactor. Pino calls `formatters.log` and Sentry calls
 * `beforeSend` with no try/catch of their own, so an exception here is an
 * unhandled crash raised from inside a logging call — the failure this module
 * was written to stop. A marker is a bad log line; a throw is a dead process.
 */
function redactSafely<T>(run: () => T, fallback: T): T {
  try {
    return run();
  } catch {
    return fallback;
  }
}

export function redactSensitiveText(
  value: string,
  options?: RedactionOptions
): string {
  return redactSafely(
    () => redactSensitiveTextValue(value, createLogContext(options)),
    REDACTION_FAILED
  );
}

/** The LOG and Sentry path: bounded depth, cycle-safe, never throws. */
export function redactSensitiveJson(
  value: unknown,
  options?: RedactionOptions
): unknown {
  return redactSafely(
    () => redactSensitiveJsonValue(value, 0, createLogContext(options)),
    REDACTION_FAILED
  );
}

/**
 * The STORED-or-DISPLAYED path: the same redaction rules without the log depth
 * cap. Use this for a value that is written to a database column or rendered to
 * an admin as the record itself — `sanitizeForJson` in `src/lib/xero-sync.ts`,
 * the admin Xero payload views, and the operation summaries built from them.
 * Those payloads are re-read and re-persisted by read-modify-write cycles, so a
 * truncation there is permanent and compounds with every pass.
 */
export function redactSensitiveRecord(value: unknown): unknown {
  return redactSafely(
    () => redactSensitiveJsonValue(value, 0, createRecordContext()),
    REDACTION_FAILED
  );
}

/** An address's query, as an object or a string. Only Sentry records one. */
export function redactSensitiveQueryParams(value: unknown): unknown {
  return redactSafely(() => {
    const ctx = createLogContext({ blankTextBeforeJson: true });

    if (typeof value === "string") {
      return redactSensitiveTextValue(value, ctx);
    }

    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return redactSensitiveJsonValue(value, 0, ctx);
    }

    ctx.ancestors.add(value);
    try {
      return Object.fromEntries(
        Object.entries(value).map(([key, entryValue]) => [
          key,
          isSensitiveQueryKey(key)
            ? REDACTED_SECRET
            : redactSensitiveJsonValue(entryValue, 1, ctx),
        ])
      );
    } finally {
      ctx.ancestors.delete(value);
    }
  }, REDACTION_FAILED);
}

/**
 * Pretty-printed for an admin reading a stored payload, so it uses the
 * stored-record limits rather than the log cap: the value on screen is the
 * record, not a line about it.
 */
export function formatRedactedJson(value: unknown): string {
  return redactSafely(
    () => JSON.stringify(redactSensitiveRecord(value ?? null), null, 2),
    REDACTION_FAILED
  );
}

/** Every mark this redactor leaves where it took something out, or could not read it. */
const REDACTION_MARKS = [REDACTED_SECRET, HIDDEN_ADDRESS, TRUNCATED_BRANCH, CIRCULAR_REFERENCE, UNREADABLE_VALUE, REDACTION_FAILED];

/**
 * Whether a stored record holds one of this redactor's marks anywhere, so it is not
 * word for word what was handed to it (ALP-1179). A request that carries one is
 * never sent again: the mark would go in place of what it stands for.
 */
export function holdsRedactionMark(value: unknown): boolean {
  const text = JSON.stringify(value) ?? "";
  return REDACTION_MARKS.some((mark) => text.includes(mark));
}
