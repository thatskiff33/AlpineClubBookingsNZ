import type { Metadata } from "next";
import { HubLandingPage } from "@/components/admin/hub-landing";

export const metadata: Metadata = { title: "Club settings" };

export default function SettingsLandingPage() {
  return <HubLandingPage hubKey="settings" />;
}
