/**
 * Type-only send-path checks for single-use email links (`INV-AUTH-015`).
 *
 * `sendEmail` and the admin-alert wrappers read these types so a `TokenLink`
 * can sit in `templateData` only for a `TOKEN_LINK_TEMPLATES` email, under
 * that row's link key. Runtime sending does not import this module.
 */
import type {
  TOKEN_LINK_TEMPLATES,
  TokenLink,
  TokenLinkTemplateName,
} from "@/lib/email-token-links";

/**
 * True when `V` still carries the `TokenLink` brand. `TokenLink` is a subtype
 * of `string`, so a plain `Exclude` would not see it; `Extract` does.
 */
type HasBrand<V> = [Extract<V, TokenLink>] extends [never] ? false : true;

type IsNever<T> = [T] extends [never] ? true : false;

type LinkKeyOf<N extends TokenLinkTemplateName> =
  (typeof TOKEN_LINK_TEMPLATES)[N]["link"];

/**
 * A `TokenLink` constituent is `never` unless every name in `N` is a
 * `TOKEN_LINK_TEMPLATES` key and the property is a link key shared by all of
 * them. `[N] extends […]` stops a union from distributing, which would accept
 * the link when only one arm is a token-link email. A `string` index key is
 * refused before the link-key test, because `[LinkKeyOf<N>] extends [string]`
 * is true. A `string` or `any` name is refused first (`string extends N`);
 * `never` is refused next, because it satisfies the token-link name test.
 * Plain `string` stays allowed in the data, so a composed `ical` block and a
 * stored renderer bag still type-check.
 *
 * A property typed `any` is also refused: `HasBrand<any>` is true, so the
 * property becomes `never`. An `any` value could hide a link.
 */
type CheckedData<N extends string, D> = {
  [K in keyof D]: HasBrand<D[K]> extends true
    ? string extends N
      ? never
      : IsNever<N> extends true
        ? never
        : string extends K
          ? never
          : [N] extends [TokenLinkTemplateName]
            ? [LinkKeyOf<N>] extends [K]
              ? D[K]
              : never
            : never
    : D[K];
};

/**
 * Template data `sendEmail` accepts for template `N`. `NoInfer` keeps `D` from
 * widening through the intersection: without it, `maybeLink ?? ""` can lose
 * the brand after `""` widens and slip into a non-token email.
 *
 * Admin-alert wrappers take this with `N` as `string`, so a branded link is
 * refused there too: those helpers cannot prove the template is on the list.
 *
 * `sendEmail` takes a present name as `N`. A name that is or may be omitted
 * (`N | undefined`) is checked as `N | DefaultTemplateName`, the name it is
 * sent under, so it never carries a link but plain data still compiles. The
 * type default and the run-time default both come from `DefaultTemplateName`;
 * the `as N` on the run-time default keeps the parameter typed as `N`.
 *
 * `D` defaults to `never`, not `EmailTemplateData`. An explicit type argument
 * such as `sendEmail<"waitlist-offer">` stops inference of `D`, and the wide
 * bag would then accept a `TokenLink` because the brand is a subtype of
 * `string`.
 */
export type SendTemplateData<N extends string, D> = NoInfer<D> &
  CheckedData<N, D>;

/**
 * The name an email is sent and logged under when `templateName` is omitted.
 * `sendEmail`'s type default and its run-time default both read this, so an
 * omitted name is checked as the name it is sent under.
 */
export type DefaultTemplateName = "unknown";

/**
 * A `string` that is not a `TokenLink`. `subject`, `text`, `to` and
 * `logRecipient` use this so a branded link cannot be passed there. `html`
 * cannot: a template literal holding the link widens to `string`.
 */
export type UnbrandedEmailString = string & { readonly __tokenLink?: never };
