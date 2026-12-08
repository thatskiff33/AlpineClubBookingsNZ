import type { Metadata } from "next";
import { HubLandingPage } from "@/components/admin/hub-landing";

export const metadata: Metadata = { title: "Website" };

export default function WebsiteLandingPage() {
  return <HubLandingPage hubKey="website" />;
}
