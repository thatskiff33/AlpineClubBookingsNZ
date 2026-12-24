/**
 * Stops a page whose address holds an emailed link's token from sending that
 * address in the Referer header, on a link out or on its own later requests.
 * React moves the tag into `<head>`. Files the browser asks for before it reads
 * the tag still send the header, so logs and Sentry redact it as well.
 */
export function NoReferrerMeta() {
  return <meta name="referrer" content="no-referrer" />;
}
