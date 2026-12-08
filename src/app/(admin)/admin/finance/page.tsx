import type { Metadata } from "next";
import { HubLandingPage } from "@/components/admin/hub-landing";

export const metadata: Metadata = { title: "Finance" };

export default function FinanceLandingPage() {
  return <HubLandingPage hubKey="finance" />;
}
