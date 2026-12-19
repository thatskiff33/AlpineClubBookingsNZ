/**
 * Type-only send-path checks for single-use email links (`INV-AUTH-015`).
 *
 * `sendEmail` and the admin-alert wrappers read these types so a `TokenLink`
 * can sit in `templateData` only for a `TOKEN_LINK_TEMPLATES` email, under
 * that row's link key, and only when the link was built for that row's route.
 * Runtime sending does not import this module.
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

/** The route each row of `N` names, read from the table itself. */
type RouteOf<N extends TokenLinkTemplateName> =
  (typeof TOKEN_LINK_TEMPLATES)[N]["route"];

type UnionToIntersection<U> = (
  U extends unknown ? (arg: U) => void : never
) extends (arg: infer I) => void
  ? I
  : never;

/**
 * `T` when it is exactly one route, else `never`. Two different string
 * literals intersect to `never`, so a union's intersection is `never` and a
 * single literal's is itself.
 */
type Single<T> = IsNever<UnionToIntersection<T>> extends true ? never : T;

/** The route a branded value was built for: a union if it may be several. */
type LinkRouteOf<V> =
  Extract<V, TokenLink> extends TokenLink<infer R> ? R : never;

/**
 * True when every name in `N` names one and the same route, and the value was
 * built for exactly that route. A bare `TokenLink` (every route), a route
 * picked at run time (a union), `any` and `never` are all refused. When
 * the names' rows differ (or `N` is `never`), `Single` is `never`, which no
 * route other than `never` extends, and `never` is refused first.
 */
type RouteMatches<N extends TokenLinkTemplateName, V> =
  IsNever<LinkRouteOf<V>> extends true
    ? false
    : string extends LinkRouteOf<V>
      ? false
      : [LinkRouteOf<V>] extends [Single<RouteOf<N>>]
        ? true
        : false;

/**
 * A `TokenLink` constituent is `never` unless every name in `N` is a
 * `TOKEN_LINK_TEMPLATES` key, the property is a link key shared by all of
 * them, and the link was built for the one route those rows name
 * (`RouteMatches`). `[N] extends […]` stops a union from distributing, which
 * would accept the link when only one arm is a token-link email. A `string`
 * index key is refused before the link-key test, because
 * `[LinkKeyOf<N>] extends [string]` is true. A `string` or `any` name is
 * refused first (`string extends N`); `never` is refused next, because it
 * satisfies the token-link name test.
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
              ? RouteMatches<N, D[K]> extends true
                ? D[K]
                : never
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
