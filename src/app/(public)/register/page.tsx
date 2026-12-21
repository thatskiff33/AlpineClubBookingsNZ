import type { Metadata } from "next";
import { redirect } from "next/navigation";

// The page only redirects, so this title shows for no longer than the redirect
// takes. It is set so the old address never falls back to the club's default
// tab title (#5217).
//
// `noindex` for the same reason: this address is never a page of its own.
// It is only a backstop, because the redirect may be a bare 307 that never
// sends this metadata. `src/app/robots.ts` lets a crawler fetch the address,
// so the crawler follows the redirect to the application form rather than
// listing the old address.
export const metadata: Metadata = {
  title: "Register",
  robots: { index: false, follow: false },
};

export default function RegisterPage() {
  redirect("/join/apply");
}
