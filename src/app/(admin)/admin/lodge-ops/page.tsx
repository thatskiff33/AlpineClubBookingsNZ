import type { Metadata } from "next";
import { HubLandingPage } from "@/components/admin/hub-landing";

export const metadata: Metadata = { title: "Lodge" };

export default function LodgeOpsLandingPage() {
  return <HubLandingPage hubKey="lodge-ops" />;
}
