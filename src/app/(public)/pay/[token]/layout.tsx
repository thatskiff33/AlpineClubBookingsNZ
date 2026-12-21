import type { Metadata } from "next";

// The page is a client component, which cannot export metadata, so this server
// layout gives the route its own tab title (#4951); the root template appends
// the club name. Fixed text only: a tab title lands in history and screenshots,
// so it never carries a name, an amount or a token.
export const metadata: Metadata = {
  title: "Pay for your booking",
  // The plain emailed link needs a click to start payment. Stripe return URLs
  // can also POST to the disallowed payment-intent API on load.
  robots: { index: false, follow: false },
};

export default function PayByLinkLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return <>{children}</>;
}
