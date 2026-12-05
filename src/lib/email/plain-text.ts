import { randomUUID } from "crypto";
import {
  bookingAddToCalendarBlock,
  replaceBookingAddToCalendarHtmlRows,
} from "@/lib/calendar-links";
import { htmlToPlainText } from "@/lib/email-text";

/**
 * The text/plain part of an outbound email, derived from its final HTML. Every
 * send path (the first send and the retry worker) reads this one function.
 *
 * The add-to-calendar icon row has no link text, so the generic conversion
 * would print its three addresses as one run-on string (#5717). Each row is
 * held as a random placeholder through the conversion and then written as
 * `bookingAddToCalendarBlock` lines, one labelled link per line, using the
 * links as they stand in the HTML. The HTML itself is not changed.
 */
export function emailPlainTextFromHtml(html: string): string {
  const blocks = new Map<string, string>();
  const marked = replaceBookingAddToCalendarHtmlRows(html, (links) => {
    const placeholder = `calendar-${randomUUID()}`;
    blocks.set(placeholder, bookingAddToCalendarBlock(links));
    return placeholder;
  });
  let text = htmlToPlainText(marked);
  for (const [placeholder, block] of blocks) {
    text = text.split(placeholder).join(block);
  }
  return text;
}
