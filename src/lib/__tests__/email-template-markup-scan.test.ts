import { describe, expect, it, vi } from "vitest";

// Validation reads no database; the renderer module only imports the client.
vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { linearReadBudgetMs, realElapsedMs } from "@/lib/__tests__/helpers/clock";
import { validateEmailTemplateContent } from "@/lib/email-message-renderer";
import { findBracketedSpans } from "@/lib/email-template-markup-scan";
import { containsHtmlTag } from "@/lib/html-tag-scan";

// The template editor's square-bracket and raw-HTML checks (#5639): that they
// find exactly what the patterns they replaced found, and that reading a long
// field costs time in step with its length.

// The two checks as they were before #5639. They are the reference: each took
// time in the square of a long run's length, and nothing else about them was
// wrong.
function bracketedSpansByPattern(value: string): string[] {
  return value.match(/\[[^\]]*\]/g) ?? [];
}

function containsHtmlTagByPattern(value: string): boolean {
  return /<\/?[a-z][^>]*>/i.test(value);
}

describe("template markup findings", () => {
  it.each<[string, string[], boolean]>([
    // Ordinary templates.
    ["Hi {{firstName}},\n\nYour booking at {{lodgeName}} is confirmed.", [], false],
    ["Door code: {{doorCode}} [only when a door code is set]", ["[only when a door code is set]"], false],
    ["[first] then [second]", ["[first]", "[second]"], false],
    ["[]", ["[]"], false],
    ["[first line\nsecond line]", ["[first line\nsecond line]"], false],
    // Nested and unclosed brackets: a note runs from a `[` to the first `]`.
    ["[outer [inner] tail]", ["[outer [inner]"], false],
    ["[[double]]", ["[[double]"], false],
    ["[never closed", [], false],
    ["closed] then [open", [], false],
    ["[one] then [unclosed", ["[one]"], false],
    ["][", [], false],
    // Tags with and without attributes, in either case, opening and closing.
    ["Read the <b>hut rules</b>", [], true],
    ['<a href="https://example.org">the club site</a>', [], true],
    ["<BR>", [], true],
    ["</p>", [], true],
    ["<br/>", [], true],
    ['<p\nclass="note">', [], true],
    ["a<b and c>d", [], true],
    ["<<b>", [], true],
    ["< <i >", [], true],
    // `<` that opens no tag, and a tag start that nothing closes.
    ["</", [], false],
    ["</>", [], false],
    ["<1>", [], false],
    ["< b>", [], false],
    ["Bunks <3, and 5 > 4", [], false],
    ["<é>", [], false],
    // Not letters from A to Z, though ignoring case can fold them to one: the
    // Kelvin sign and the long s.
    ["<\u212A>", [], false],
    ["<\u017F>", [], false],
    ["<b", [], false],
    ["> then <b", [], false],
    ["</ b> then <i", [], false],
    // Both at once.
    ["[note with <b>]", ["[note with <b>]"], true],
  ])("reads %j as notes %j, HTML %j", (value, notes, hasHtmlTag) => {
    expect(bracketedSpansByPattern(value)).toEqual(notes);
    expect(findBracketedSpans(value)).toEqual(notes);
    expect(containsHtmlTagByPattern(value)).toBe(hasHtmlTag);
    expect(containsHtmlTag(value)).toBe(hasHtmlTag);
  });

  it("agrees with the patterns on every short string of markup characters", () => {
    const alphabet = ["[", "]", "<", "/", ">", "a", "Z", "1", " "];
    const disagreements: string[] = [];
    let values = [""];
    for (let length = 1; length <= 5; length += 1) {
      values = values.flatMap((prefix) => alphabet.map((char) => prefix + char));
      for (const value of values) {
        const sameSpans =
          findBracketedSpans(value).join("\n") === bracketedSpansByPattern(value).join("\n");
        if (!sameSpans || containsHtmlTag(value) !== containsHtmlTagByPattern(value)) {
          disagreements.push(value);
        }
      }
    }
    expect(disagreements).toEqual([]);
  });

  it("reports each field's findings to the editor in the same order", () => {
    const validation = validateEmailTemplateContent({
      templateName: "booking-confirmed",
      subject: "Confirmed [draft] <i>",
      bodyText: "<p>Door code: {{doorCode}} [only when set] [and [again]",
    });

    expect(
      validation.issues
        .filter((issue) => issue.code === "raw_html" || issue.code === "bracket_annotation")
        .map(({ code, field, annotations }) => ({ code, field, annotations })),
    ).toEqual([
      { code: "raw_html", field: "subject", annotations: undefined },
      { code: "raw_html", field: "bodyText", annotations: undefined },
      { code: "bracket_annotation", field: "subject", annotations: ["[draft]"] },
      {
        code: "bracket_annotation",
        field: "bodyText",
        annotations: ["[only when set]", "[and [again]"],
      },
    ]);
    expect(validation.bracketAnnotations).toEqual([
      "[draft]",
      "[only when set]",
      "[and [again]",
    ]);
  });

  // A note is named whole even when it holds " | ": the notes travel as a
  // list, never joined into one string and split back.
  it("names a note holding a pipe once, whole, and keeps several notes in order", () => {
    const validation = validateEmailTemplateContent({
      templateName: "booking-confirmed",
      subject: "Confirmed [Mon | Tue only]",
      bodyText: "Door code: {{doorCode}} [a | b] then [c] and [d | e | f]",
    });

    expect(
      validation.issues
        .filter((issue) => issue.code === "bracket_annotation")
        .map(({ field, annotations }) => ({ field, annotations })),
    ).toEqual([
      { field: "subject", annotations: ["[Mon | Tue only]"] },
      { field: "bodyText", annotations: ["[a | b]", "[c]", "[d | e | f]"] },
    ]);
    expect(validation.bracketAnnotations).toEqual([
      "[Mon | Tue only]",
      "[a | b]",
      "[c]",
      "[d | e | f]",
    ]);
  });
});

describe("template markup checks on a long field", () => {
  // Each field is one 20,000-character run. A check that reads to the end of
  // the field from every `[` or `<a` takes time in the square of its length
  // (hundreds of milliseconds per field when these did); one pass takes well
  // under a millisecond. The bound, a microsecond per character, is generous
  // on purpose: it separates linear from quadratic, not fast from slow.
  const length = 20_000;

  function expectLinearRead(
    fields: string[],
    expected: { rawHtmlFields: string[]; bracketAnnotations: string[] },
  ) {
    const startedAt = process.hrtime.bigint();
    for (const field of fields) {
      const validation = validateEmailTemplateContent({
        templateName: "password-reset",
        subject: field,
        bodyText: `${field} {{resetUrl}}`,
      });
      expect(
        validation.issues
          .filter((issue) => issue.code === "raw_html")
          .map((issue) => issue.field),
      ).toEqual(expected.rawHtmlFields);
      expect(validation.bracketAnnotations).toEqual(expected.bracketAnnotations);
    }
    const totalLength = fields.length * length * 2;
    expect(realElapsedMs(startedAt)).toBeLessThan(linearReadBudgetMs(totalLength));
  }

  it("reads a run of unclosed square brackets in time linear in its length", () => {
    expectLinearRead(["[".repeat(length), "[a".repeat(length / 2)], {
      rawHtmlFields: [],
      bracketAnnotations: [],
    });
  });

  // The note before the run is still found, once in the subject and once in
  // the body.
  it("reads a note followed by a run of unclosed square brackets in linear time", () => {
    expectLinearRead(
      [`[note]${"[".repeat(length - 6)}`, `[note]${"[a".repeat(length / 2 - 3)}`],
      { rawHtmlFields: [], bracketAnnotations: ["[note]", "[note]"] },
    );
  });

  // Thousands of short notes, each holding a pipe: gathering them stays in
  // step with the field's length, and each comes back whole.
  it("gathers a field full of notes in time linear in its length", () => {
    const note = "[a | b]";
    const count = Math.floor(length / note.length);
    expectLinearRead([note.repeat(count)], {
      rawHtmlFields: [],
      bracketAnnotations: Array.from({ length: count * 2 }, () => note),
    });
  });

  it("reads a run of unclosed tag starts in time linear in its length", () => {
    expectLinearRead(
      [
        "<a".repeat(length / 2),
        "<A".repeat(length / 2),
        "</a".repeat(Math.ceil(length / 3)).slice(0, length),
        `>${"<a".repeat(length / 2)}`.slice(0, length),
      ],
      { rawHtmlFields: [], bracketAnnotations: [] },
    );
  });
});
