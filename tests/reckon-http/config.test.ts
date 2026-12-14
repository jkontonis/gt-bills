import { describe, expect, it } from "vitest";
import { reckonConfigFromEnv } from "@/lib/reckon/config";
import { ReckonConfigError } from "@/lib/reckon/types";

const FULL = {
  RECKON_CLIENT_ID: "abc123",
  RECKON_CLIENT_SECRET: "s3cret",
  RECKON_REDIRECT_URI: "https://bills.example.com/api/reckon/callback",
  RECKON_SUBSCRIPTION_KEY: "key-1",
};

describe("reckonConfigFromEnv", () => {
  it("uses Reckon's live addresses and the documented scope by default", () => {
    expect(reckonConfigFromEnv(FULL)).toEqual({
      apiBase: "https://api.reckon.com/RAH",
      identityBase: "https://identity.reckon.com",
      clientId: "abc123",
      clientSecret: "s3cret",
      redirectUri: "https://bills.example.com/api/reckon/callback",
      subscriptionKey: "key-1",
      scope: "openid read write offline_access",
    });
  });

  it("names every missing setting at once", () => {
    try {
      reckonConfigFromEnv({ RECKON_CLIENT_ID: "abc123", RECKON_REDIRECT_URI: "   " });
      expect.unreachable("should have thrown");
    } catch (e) {
      expect(e).toBeInstanceOf(ReckonConfigError);
      expect((e as ReckonConfigError).missing).toEqual(["RECKON_CLIENT_SECRET", "RECKON_REDIRECT_URI", "RECKON_SUBSCRIPTION_KEY"]);
      expect((e as Error).message).toContain("RECKON_CLIENT_SECRET, RECKON_REDIRECT_URI, RECKON_SUBSCRIPTION_KEY");
    }
    expect(() => reckonConfigFromEnv({})).toThrowError(/RECKON_CLIENT_ID, RECKON_CLIENT_SECRET, RECKON_REDIRECT_URI, RECKON_SUBSCRIPTION_KEY/);
  });

  it("never puts a secret's value in the error", () => {
    try {
      reckonConfigFromEnv({ RECKON_CLIENT_SECRET: "s3cret-value", RECKON_SUBSCRIPTION_KEY: "key-value" });
      expect.unreachable("should have thrown");
    } catch (e) {
      expect((e as Error).message).not.toContain("s3cret-value");
      expect((e as Error).message).not.toContain("key-value");
    }
  });

  it("trims values and strips trailing slashes from the bases", () => {
    const cfg = reckonConfigFromEnv({
      RECKON_CLIENT_ID: "  abc123 ",
      RECKON_CLIENT_SECRET: " s3cret\n",
      RECKON_REDIRECT_URI: " https://bills.example.com/api/reckon/callback ",
      RECKON_SUBSCRIPTION_KEY: "\tkey-1 ",
      RECKON_API_BASE: " http://127.0.0.1:4010/RAH// ",
      RECKON_IDENTITY_BASE: "http://127.0.0.1:4010/",
    });
    expect(cfg.clientId).toBe("abc123");
    expect(cfg.clientSecret).toBe("s3cret");
    expect(cfg.subscriptionKey).toBe("key-1");
    expect(cfg.apiBase).toBe("http://127.0.0.1:4010/RAH");
    expect(cfg.identityBase).toBe("http://127.0.0.1:4010");
  });

  it("leaves the callback address exactly as registered, trailing slash and all", () => {
    expect(reckonConfigFromEnv({ ...FULL, RECKON_REDIRECT_URI: "http://localhost/" }).redirectUri).toBe("http://localhost/");
  });

  it("lets RECKON_SCOPE override the scope", () => {
    expect(reckonConfigFromEnv({ ...FULL, RECKON_SCOPE: " read   write " }).scope).toBe("read write");
    expect(reckonConfigFromEnv({ ...FULL, RECKON_SCOPE: "  " }).scope).toBe("openid read write offline_access");
  });

  it("refuses a base that would send the token and password in the clear", () => {
    expect(() => reckonConfigFromEnv({ ...FULL, RECKON_API_BASE: "http://api.reckon.com/RAH" })).toThrowError(/RECKON_API_BASE \(must start with https:\/\/\)/);
    expect(() => reckonConfigFromEnv({ ...FULL, RECKON_IDENTITY_BASE: "http://identity.reckon.com" })).toThrowError(/RECKON_IDENTITY_BASE/);
    expect(() => reckonConfigFromEnv({ ...FULL, RECKON_API_BASE: "api.reckon.com/RAH" })).toThrowError(ReckonConfigError);
    // this machine (the mock) is the one exception
    expect(reckonConfigFromEnv({ ...FULL, RECKON_API_BASE: "http://localhost:4010/RAH" }).apiBase).toBe("http://localhost:4010/RAH");
  });

  it("refuses an API base with the version on the end, since the version is added per call", () => {
    expect(() => reckonConfigFromEnv({ ...FULL, RECKON_API_BASE: "https://api.reckon.com/RAH/v4" })).toThrowError(/leave the \/v4 off/);
    expect(() => reckonConfigFromEnv({ ...FULL, RECKON_API_BASE: "https://api.reckon.com/RAH/V2/" })).toThrowError(ReckonConfigError);
  });

  it("refuses a base carrying a query string or credentials", () => {
    expect(() => reckonConfigFromEnv({ ...FULL, RECKON_API_BASE: "https://api.reckon.com/RAH?subscription-key=abc" })).toThrowError(ReckonConfigError);
    expect(() => reckonConfigFromEnv({ ...FULL, RECKON_IDENTITY_BASE: "https://user:pw@identity.reckon.com" })).toThrowError(ReckonConfigError);
  });
});
