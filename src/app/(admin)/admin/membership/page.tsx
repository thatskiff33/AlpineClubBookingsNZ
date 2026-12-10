import type { Metadata } from "next";
import { HubLandingPage } from "@/components/admin/hub-landing";

export const metadata: Metadata = { title: "Members" };

export default function MembershipLandingPage() {
  return <HubLandingPage hubKey="members" />;
}
