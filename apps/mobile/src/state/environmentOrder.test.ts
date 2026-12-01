import type { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  orderEnvironmentsByPreference,
  reorderEnvironmentOrder,
  sortEnvironmentsWithPreferenceFallback,
} from "./environmentOrder";

const envId = (value: string) => value as EnvironmentId;

describe("environmentOrder", () => {
  it("keeps original reference when order is empty or already matches", () => {
    const items = [
      { environmentId: envId("work"), label: "Work" },
      { environmentId: envId("home"), label: "Home" },
    ];
    expect(orderEnvironmentsByPreference(items, undefined)).toBe(items);
    expect(orderEnvironmentsByPreference(items, [])).toBe(items);
    expect(orderEnvironmentsByPreference(items, ["work", "home"])).toBe(items);
  });

  it("orders saved environments first and preserves relative order of unlisted ones", () => {
    const items = [
      { environmentId: envId("work"), label: "Work" },
      { environmentId: envId("us4"), label: "US4" },
      { environmentId: envId("mba"), label: "Work-MBA" },
      { environmentId: envId("home"), label: "Home" },
      { environmentId: envId("win11"), label: "Win11" },
    ];
    expect(
      orderEnvironmentsByPreference(items, ["home", "work", "home"]).map(
        (item) => item.environmentId,
      ),
    ).toEqual(["home", "work", "us4", "mba", "win11"]);
  });

  it("sorts by preference order first and falls back alphabetically for unlisted environments", () => {
    const items = [
      { environmentId: envId("win11"), label: "Win11" },
      { environmentId: envId("work"), label: "Work" },
      { environmentId: envId("us4"), label: "US4" },
      { environmentId: envId("home"), label: "Home" },
    ];
    expect(
      sortEnvironmentsWithPreferenceFallback(items, ["us4", "work"]).map(
        (item) => item.environmentId,
      ),
    ).toEqual(["us4", "work", "home", "win11"]);
  });

  it("supports case-insensitive alphabetical fallback", () => {
    const items = [
      { environmentId: envId("b"), label: "beta" },
      { environmentId: envId("a"), label: "Alpha" },
    ];
    expect(
      sortEnvironmentsWithPreferenceFallback(items, undefined, { caseInsensitive: true }).map(
        (item) => item.environmentId,
      ),
    ).toEqual(["a", "b"]);
  });

  it("reorders visible environments while keeping non-visible saved IDs intact", () => {
    const visible = [envId("work"), envId("us4"), envId("home")];
    expect(reorderEnvironmentOrder(["offline-box", "work", "us4", "home"], visible, 2, 0)).toEqual([
      "home",
      "work",
      "us4",
      "offline-box",
    ]);
    expect(reorderEnvironmentOrder(undefined, visible, 0, 2)).toEqual(["us4", "home", "work"]);
    expect(reorderEnvironmentOrder(["work", "us4"], visible, 1, 1)).toEqual(["work", "us4"]);
  });
});
