import { describe, expect, it } from "vitest";
import {
  ApiRefusalError,
  MODULE_DISABLED_ERROR_CODE,
  apiErrorCodeFromBody,
  apiErrorMessageFromBody,
  apiErrorMessageFromResponse,
  apiQuestionCodeFromBody,
  apiRefusalFromResponse,
  readApiErrorBody,
  readApiObjectOrEmpty,
  readApiObjectOrNull,
  refusalMessageOr,
  wordedForbiddenRefusal,
} from "@/lib/api-error-message";
import { emailPreviewRefusal, sendEmailWrite } from "@/components/admin/email-settings/email-settings-refusals";

const FALLBACK = "Failed to save";

describe("apiErrorMessageFromResponse", () => {
  it("uses the server's own curated sentence", async () => {
    const message = await apiErrorMessageFromResponse(
      Response.json({ error: "Lodge not found or not active" }, { status: 400 }),
      FALLBACK,
    );
    expect(message).toBe("Lodge not found or not active");
  });

  it("reads only `error`, never the rest of the body", async () => {
    const message = await apiErrorMessageFromResponse(
      Response.json(
        {
          error: "Invalid input",
          details: { fieldErrors: { lodgeId: ["Required"] } },
          meta: { constraint: "BedAllocationSettings_pkey" },
        },
        { status: 400 },
      ),
      FALLBACK,
    );
    expect(message).toBe("Invalid input");
  });

  it.each([
    ["a non-JSON body", new Response("<html>502 Bad Gateway</html>", { status: 502 })],
    ["an empty body", new Response(null, { status: 500 })],
    ["a JSON array", Response.json(["nope"], { status: 500 })],
    ["a JSON string", Response.json("nope", { status: 500 })],
    ["a body with no error field", Response.json({ ok: false }, { status: 500 })],
    ["a non-string error", Response.json({ error: { code: 7 } }, { status: 500 })],
    ["a blank error", Response.json({ error: "   " }, { status: 500 })],
  ])("falls back for %s", async (_case, response) => {
    expect(await apiErrorMessageFromResponse(response, FALLBACK)).toBe(FALLBACK);
  });

  it("trims the sentence it returns", async () => {
    expect(
      await apiErrorMessageFromResponse(
        Response.json({ error: "  Not found  " }, { status: 404 }),
        FALLBACK,
      ),
    ).toBe("Not found");
  });
});

describe("apiErrorMessageFromBody", () => {
  it("applies the same rule one step later, for a caller that already parsed", () => {
    expect(
      apiErrorMessageFromBody({ error: "Lodge not found or not active" }, FALLBACK),
    ).toBe("Lodge not found or not active");
    expect(apiErrorMessageFromBody(null, FALLBACK)).toBe(FALLBACK);
    expect(apiErrorMessageFromBody(["nope"], FALLBACK)).toBe(FALLBACK);
  });

  /**
   * #3445 — the two divergences the private copies had drifted into, settled
   * on every admin surface. Most copies used `?? fallback`, which rendered an
   * EMPTY red alert for a blank message; none checked the message was text, so
   * an object rendered as "[object Object]". Each case here is one of those
   * screens' failed saves, and each must explain itself.
   */
  describe("the two answers every converged screen now gives (#3445)", () => {
    it.each([
      ["an empty string", ""],
      ["whitespace only", "   \n\t"],
    ])("a blank message (%s) falls back to the screen's fixed sentence", (_case, error) => {
      expect(apiErrorMessageFromBody({ error }, FALLBACK)).toBe(FALLBACK);
    });

    it.each([
      ["an object", { code: 7, message: "Invalid input" }],
      ["an array of strings", ["Invalid input"]],
      ["a number", 500],
      ["a boolean", false],
      ["null", null],
    ])("a non-text message (%s) falls back rather than being stringified", (_case, error) => {
      const message = apiErrorMessageFromBody({ error }, FALLBACK);
      expect(message).toBe(FALLBACK);
      expect(message).not.toContain("[object Object]");
    });

    it("a real string passes through untouched", () => {
      expect(
        apiErrorMessageFromBody({ error: "This membership type is still in use" }, FALLBACK),
      ).toBe("This membership type is still in use");
    });
  });
});

/**
 * The email template panel is DELIBERATELY different: it keeps the shared rule's
 * sentence and appends a validation error's issue list to it, so the two answers
 * above hold there too. Pin the one that is easiest to state as a contract: the
 * issue list is joined onto the headline, and the headline is still the shared
 * rule's sentence, never an empty headline with a list hanging off it.
 */
describe("a deliberately different reader stays different, on top of the shared rule", () => {
  const FAILED = "Failed to save email template";
  const refusedSave = (body: unknown) => sendEmailWrite("template", async () => Response.json(body, { status: 400 }));

  it("prefers the validation issue list the email template panel appends", async () => {
    expect(await refusedSave({ error: "Invalid email template", issues: [{ message: "Subject is required" }] })).toMatchObject({
      message: "Invalid email template: Subject is required",
    });
    expect(await refusedSave({ error: "", issues: [{ message: "Subject is required" }] })).toMatchObject({
      message: `${FAILED}: Subject is required`,
    });
    expect(await refusedSave({ error: { code: 7 }, issues: [] })).toMatchObject({ message: FAILED });
    expect(emailPreviewRefusal(400, { error: "Invalid email template", issues: [{ message: "Subject is required" }] }).message).toBe(
      "Invalid email template: Subject is required",
    );
  });
});

describe("apiQuestionCodeFromBody", () => {
  it("reads the route's code from a reply the officer may answer", () => {
    expect(apiQuestionCodeFromBody(409, { error: "Confirm", code: "CONFIRM_REQUIRED" })).toBe("CONFIRM_REQUIRED");
    expect(apiQuestionCodeFromBody(400, { error: "No code" })).toBeNull();
  });

  it("never reads a 403 as a question, whatever code it carries", () => {
    expect(apiQuestionCodeFromBody(403, { error: "Not allowed.", code: "CONFIRM_REQUIRED" })).toBeNull();
  });
});

describe("apiErrorCodeFromBody", () => {
  /**
   * #2931 — the reason the code exists rather than a status test. A module-gated
   * route answers 404 for the module being off AND for an anonymous caller
   * (`moduleGatedNotFoundResponse` in `src/lib/session-guards.ts`), so only the
   * body can tell a screen which refusal it is holding.
   */
  it("names a module refusal", () => {
    expect(
      apiErrorCodeFromBody({ error: "Not found", code: MODULE_DISABLED_ERROR_CODE }),
    ).toBe("MODULE_DISABLED");
  });

  it.each([
    ["the anonymous caller's bare 404 body", { error: "Not found" }],
    ["an empty code", { error: "Not found", code: "" }],
    ["a non-string code", { error: "Not found", code: 404 }],
    ["a non-object body", "MODULE_DISABLED"],
    ["an array body", ["MODULE_DISABLED"]],
    ["no body at all", null],
  ])("reports no code for %s", (_case, body) => {
    expect(apiErrorCodeFromBody(body)).toBeNull();
  });
});

describe("readApiErrorBody", () => {
  it("hands the same parsed body to both readers, from one read", async () => {
    const body = await readApiErrorBody(
      Response.json(
        { error: "Not found", code: MODULE_DISABLED_ERROR_CODE },
        { status: 404 },
      ),
    );
    expect(apiErrorCodeFromBody(body)).toBe(MODULE_DISABLED_ERROR_CODE);
    expect(apiErrorMessageFromBody(body, FALLBACK)).toBe("Not found");
  });

  it("is null rather than a throw when the body is not JSON", async () => {
    expect(
      await readApiErrorBody(new Response("<html>502</html>", { status: 502 })),
    ).toBeNull();
  });
});

describe("readApiObjectOrNull and readApiObjectOrEmpty", () => {
  it("hand back a JSON object body as it was sent", async () => {
    const sent = { membershipTypes: [{ id: "t1" }], error: "kept" };

    expect(await readApiObjectOrNull(Response.json(sent))).toEqual(sent);
    expect(await readApiObjectOrEmpty(Response.json(sent))).toEqual(sent);
  });

  it.each([
    ["an HTML error page", () => new Response("<html>502</html>", { status: 502 })],
    ["an empty body", () => new Response(null, { status: 500 })],
    ["a truncated JSON body", () => new Response('{"error":', { status: 500 })],
    ["a JSON array", () => Response.json(["nope"])],
    ["a JSON string", () => Response.json("nope")],
    ["a bare null", () => Response.json(null)],
  ])("count %s as no object: null, and empty where an object is wanted", async (_case, reply) => {
    expect(await readApiObjectOrNull(reply())).toBeNull();
    expect(await readApiObjectOrEmpty(reply())).toEqual({});
  });
});

describe("refusalMessageOr", () => {
  it("shows a thrown refusal's own sentence", async () => {
    const refusal = await apiRefusalFromResponse(
      Response.json({ error: "Not found" }, { status: 404 }),
      FALLBACK,
    );
    expect(refusalMessageOr(refusal, "Other")).toBe("Not found");
  });

  it("shows the refusal's fallback when the body is an HTML page", async () => {
    const refusal = await apiRefusalFromResponse(
      new Response("<html>502</html>", { status: 502 }),
      FALLBACK,
    );
    expect(refusalMessageOr(refusal, "Other")).toBe(FALLBACK);
  });

  it.each([
    ["a request that never got an answer", new TypeError("Failed to fetch")],
    ["a parse error on the success path", new SyntaxError("Unexpected token <")],
    ["a non-error value", "boom"],
  ])("shows the fallback, not the error's text, for %s", (_label, err) => {
    expect(refusalMessageOr(err, FALLBACK)).toBe(FALLBACK);
  });
});

describe("wordedForbiddenRefusal (ALP-749)", () => {
  it("keeps a worded 403 as its own refusal", () => {
    const refusal = wordedForbiddenRefusal({ error: "Password change required" });
    expect(refusal).toBeInstanceOf(ApiRefusalError);
    expect(refusal?.message).toBe("Password change required");
  });

  it.each([
    ["the bare word Forbidden", { error: "Forbidden" }],
    ["the bare word padded with spaces", { error: "  Forbidden  " }],
    ["an unreadable body, such as an HTML page", null],
    ["an object with no error", {}],
    ["an empty error", { error: "" }],
    ["a non-string error", { error: 403 }],
  ])("has nothing worth keeping for %s", (_label, body) => {
    expect(wordedForbiddenRefusal(body)).toBeNull();
  });
});
