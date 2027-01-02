import { NextRequest } from "next/server";

/**
 * Saves Edit Booking (`PUT /api/bookings/[id]/modify`) with these guests added:
 * the one door that adds a guest to a saved booking (#5959). `input` carries
 * anything else the body needs.
 */
export async function addGuestsInEditBooking(
  addGuests: ReadonlyArray<Record<string, unknown>>,
  input: Record<string, unknown> = {},
  bookingId = "bk1",
): Promise<Response> {
  const { PUT } = await import("@/app/api/bookings/[id]/modify/route");
  return PUT(
    new NextRequest(`http://localhost/api/bookings/${bookingId}/modify`, {
      method: "PUT",
      body: JSON.stringify({ addGuests, ...input }),
    }),
    { params: Promise.resolve({ id: bookingId }) },
  );
}

/**
 * The same save as a browser makes it on a real database: the preview first
 * (`POST .../modify-quote`), then the save carrying the figures it showed
 * (`INV-MOD-062`). `input` goes on the save alone.
 */
export async function previewAndAddGuests(
  bookingId: string,
  addGuests: ReadonlyArray<Record<string, unknown>>,
  input: Record<string, unknown> = {},
): Promise<Response> {
  const { POST } = await import("@/app/api/bookings/[id]/modify-quote/route");
  const preview = await POST(
    new NextRequest(`http://localhost/api/bookings/${bookingId}/modify-quote`, {
      method: "POST",
      body: JSON.stringify({ addGuests }),
    }),
    { params: Promise.resolve({ id: bookingId }) },
  );
  const body = (await preview.json()) as { quotedFigures?: unknown };
  if (preview.status !== 200) throw new Error(`The preview refused the guest: ${JSON.stringify(body)}`);
  return addGuestsInEditBooking(addGuests, { quotedFigures: body.quotedFigures, ...input }, bookingId);
}
