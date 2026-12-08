import type { Metadata } from "next";
import { HubLandingPage } from "@/components/admin/hub-landing";

export const metadata: Metadata = { title: "Fees & booking rules" };

export default function RulesLandingPage() {
  return <HubLandingPage hubKey="rules" />;
}
