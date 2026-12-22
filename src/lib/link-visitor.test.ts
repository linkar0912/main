import { describe, expect, it } from "vitest";
import { isPersonOpeningLink } from "./link-visitor";

const visit = (userAgent?: string, headers: Record<string, string> = {}, method = "GET") =>
  isPersonOpeningLink(new Request("https://links.example/r/sale", { method, headers: { ...(userAgent ? { "user-agent": userAgent } : {}), ...headers } }));

const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 19_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko)";
const ANDROID = "Mozilla/5.0 (Linux; Android 15; SM-A556E Build/AP3A.240905.015; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/141.0.0.0 Mobile Safari/537.36";

describe("isPersonOpeningLink", () => {
  it.each([
    ["Instagram on an iPhone", `${IPHONE} Mobile/22B83 Instagram 400.0.0.27.82 (iPhone16,1; iOS 19_1; en_IN; en; scale=3.00; 1179x2556; 670000000)`],
    ["Instagram on Android", `${ANDROID} Instagram 400.0.0.40.90 Android (35/15; 450dpi; 1080x2131; samsung; SM-A556E; a55x; s5e8845; en_IN; 670000000)`],
    ["Facebook on Android", `${ANDROID} [FB_IAB/FB4A;FBAV/490.0.0.63.82;]`],
    ["Safari", `${IPHONE} Version/19.1 Mobile/15E148 Safari/604.1`],
    ["a CUBOT phone", "Mozilla/5.0 (Linux; Android 13; CUBOT NOTE 50) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36"],
    ["a browser that sends no name", undefined],
  ])("counts %s", (_label, userAgent) => {
    expect(visit(userAgent)).toBe(true);
  });

  it.each([
    "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)",
    "meta-externalagent/1.1 (+https://developers.facebook.com/docs/sharing/webmasters/crawler)",
    "WhatsApp/2.23.20.0 A",
    "TelegramBot (like TwitterBot)",
    "Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)",
    "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15 (Applebot/0.1; +http://www.apple.com/go/applebot)",
    "curl/8.7.1",
  ])("does not count %s", (userAgent) => {
    expect(visit(userAgent)).toBe(false);
  });

  it("does not count a check of the headers or a page loaded ahead of a tap", () => {
    const safari = `${IPHONE} Version/19.1 Mobile/15E148 Safari/604.1`;
    expect(visit(safari, {}, "HEAD")).toBe(false);
    expect(visit(safari, { "sec-purpose": "prefetch;prerender" })).toBe(false);
    expect(visit(safari, { purpose: "prefetch" })).toBe(false);
  });
});
