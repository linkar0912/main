/**
 * Apps fetch a link to draw its preview, search engines and monitors follow it,
 * and scripts check that it works. "bot" counts only as the end of a word, and
 * CUBOT is a make of phone.
 */
const AUTOMATED_VISITOR = new RegExp([
  "(?<!cu)bot\\b",
  "crawler|spider|slurp",
  "facebookexternalhit|facebookcatalog|meta-external|meta-webindexer",
  "WhatsApp/|SkypeUriPreview|BingPreview|vkShare|Iframely|Embedly|Slack-ImgProxy",
  "Google-(?:InspectionTool|PageRenderer|Safety|Read-Aloud)|GoogleOther|Mediapartners-Google|googleweblight",
  "ia_archiver|HeadlessChrome|Lighthouse",
  "^(?:curl|Wget|python-requests|Python-urllib|Go-http-client|okhttp|axios|node-fetch|undici|Java|PostmanRuntime)/",
].join("|"), "i");

/**
 * Whether this request is a person opening a link. Everyone is forwarded, but a
 * preview, a check of the headers or a page loaded ahead of a tap is not a click.
 */
export function isPersonOpeningLink(request: Request): boolean {
  if (request.method === "HEAD") return false;
  const { headers } = request;
  const purpose = `${headers.get("sec-purpose") ?? ""} ${headers.get("purpose") ?? ""} ${headers.get("x-purpose") ?? ""} ${headers.get("x-moz") ?? ""}`;
  if (/prefetch|prerender|preview/i.test(purpose)) return false;
  return !AUTOMATED_VISITOR.test(headers.get("user-agent") ?? "");
}
