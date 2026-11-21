import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, sanitizeSettings } from "./settings";

describe("sanitizeSettings", () => {
  it("returns defaults for garbage", () => {
    expect(sanitizeSettings(null)).toEqual(DEFAULT_SETTINGS);
    expect(sanitizeSettings("x")).toEqual(DEFAULT_SETTINGS);
    expect(DEFAULT_SETTINGS).toMatchObject({ theme: "gronn", mode: "system", zoom: 100, rowHeight: 20, killEnabled: false });
  });

  it("clamps enums and ranges and keeps valid fields", () => {
    const s = sanitizeSettings({
      theme: "rosa",
      mode: "lys",
      zoom: 120,
      rowHeight: 28,
      singleKeys: "no",
      k9sMode: true,
      mono: "jetbrains",
      logBufferLines: 5,
      termScrollback: 1e9,
      contexts: { default: { protected: true, readOnly: "yes" }, broken: 3 },
    });
    expect(s).toEqual({
      ...DEFAULT_SETTINGS,
      mode: "lys",
      rowHeight: 28,
      k9sMode: true,
      mono: "jetbrains",
      logBufferLines: 1000,
      termScrollback: 100000,
      contexts: { default: { protected: true, readOnly: false }, broken: { protected: false, readOnly: false } },
    });
  });
});
