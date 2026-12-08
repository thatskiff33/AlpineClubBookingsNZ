import type { Metadata } from "next";
import { HubLandingPage } from "@/components/admin/hub-landing";

export const metadata: Metadata = { title: "Messages & email" };

export default function MessagesLandingPage() {
  return <HubLandingPage hubKey="messages" />;
}
