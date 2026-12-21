import type { Metadata } from "next";

// The page is a client component, which cannot export metadata, so this server
// layout gives the route its own tab title (#4951); the root template appends
// the club name. Fixed text only: a tab title lands in history and screenshots,
// so it never carries a name, an amount or a token.
//
// `noindex` because the emailed link carries a single-use token in its query.
// `src/app/robots.ts` still disallows this page, so a crawler that obeys it
// never reads this: the page's script spends the token on load, and that
// matters more than the instruction being seen. It is here for a crawler that
// fetches the page anyway.
export const metadata: Metadata = {
  title: "Confirm your new email",
  robots: { index: false, follow: false },
};

export default function ConfirmEmailChangeLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return <>{children}</>;
}
