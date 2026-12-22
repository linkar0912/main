import { describe, expect, it } from "vitest";
import { connectResultQuery, describeFacebookReturn, describeInstagramReturn, readConnectResult } from "./connect-result";

const roundTrip = (result: Parameters<typeof connectResultQuery>[0]) => readConnectResult(new URLSearchParams(connectResultQuery(result)));

describe("what the screen says after a connect", () => {
  it("names the account that came back", () => {
    expect(describeInstagramReturn("connected", roundTrip({ name: "shop.main" }))).toBe("@shop.main is connected. Your automations can use it now.");
  });

  it("says which automations came back on, and which the plan has no room for", () => {
    expect(describeInstagramReturn("connected", roundTrip({ name: "shop", restored: 3, overLimit: 1 })))
      .toBe("@shop is connected. 3 automations that stopped when it was disconnected are back on. 1 stays off, because your plan has no room for it.");
    expect(describeInstagramReturn("connected", roundTrip({ name: "shop", restored: 1 })))
      .toBe("@shop is connected. The automation that stopped when it was disconnected is back on.");
    expect(describeInstagramReturn("connected", roundTrip({ name: "shop", overLimit: 2 })))
      .toBe("@shop is connected. 2 automations stay off, because your plan has no room for them.");
    expect(describeFacebookReturn("connected", roundTrip({ restored: 2 })))
      .toBe("Facebook Page is connected and ready to reply to comments. 2 automations that stopped when it was disconnected are back on.");
  });

  it("says that nobody was answered while the account waited to be reconnected", () => {
    expect(describeInstagramReturn("connected", roundTrip({ name: "shop", missed: true })))
      .toBe("@shop is connected again. People who wrote while it was expired got no automatic reply, so check the Inbox and the Instagram app.");
  });

  it("explains that nothing changed when Instagram was signed in as somebody else", () => {
    expect(describeInstagramReturn("different-account", roundTrip({ name: "my.other", wanted: "shop" })))
      .toBe("Instagram signed you in as @my.other, so nothing was changed. To reconnect @shop, press Reconnect again and sign in to Instagram as @shop.");
    expect(describeInstagramReturn("different-account", {}))
      .toBe("Instagram signed you in as a different account, so nothing was changed. Press Reconnect again and sign in to Instagram as the account you want to reconnect.");
  });

  it("does not pretend a known account is a new one", () => {
    expect(describeInstagramReturn("connected", roundTrip({ name: "shop", known: true })))
      .toBe("@shop was connected already, so only its access was renewed. To add another account, press Connect another account and sign in to Instagram as that one.");
  });

  it("leaves every other status to the screen", () => {
    expect(describeInstagramReturn("denied", {})).toBeNull();
    expect(describeFacebookReturn("select-page", {})).toBeNull();
    expect(describeFacebookReturn("connected", {})).toBeNull();
    expect(describeInstagramReturn("connected", {})).toBe("Instagram is connected. Your automations can use it now.");
  });

  it("cannot be made to say anything else by a link", () => {
    const made = readConnectResult(new URLSearchParams({
      name: "Your account is blocked, call us", wanted: "<b>x</b>", back: "1e9", held: "-3", known: "yes",
    }));
    expect(made).toEqual({});
    expect(readConnectResult(new URLSearchParams({ name: "a".repeat(31), back: "100000" }))).toEqual({});
  });
});
