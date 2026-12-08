import type { Metadata } from "next";
import { HubLandingPage } from "@/components/admin/hub-landing";

export const metadata: Metadata = { title: "Bookings" };

export default function BookingDeskLandingPage() {
  return <HubLandingPage hubKey="bookings" />;
}
