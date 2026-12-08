import type { Metadata } from "next";
import { HubLandingPage } from "@/components/admin/hub-landing";

export const metadata: Metadata = { title: "Help & system" };

export default function SystemLandingPage() {
  return <HubLandingPage hubKey="system" />;
}
