import { describe, expect, test } from "bun:test"
import { compareInstallationVersions, isVersionNewer } from "../src/installation/version"

describe("installation version comparison", () => {
  test("compares minimax build counters numerically", () => {
    expect(compareInstallationVersions("1.19.4+minimax.2", "1.19.4+minimax.3")).toBeLessThan(0)
    expect(compareInstallationVersions("1.19.4+minimax.10", "1.19.4+minimax.3")).toBeGreaterThan(0)
    expect(compareInstallationVersions("1.19.4+minimax.3", "1.19.4+minimax.3")).toBe(0)
    expect(isVersionNewer("1.19.4+minimax.4", "1.19.4+minimax.3")).toBe(true)
    expect(isVersionNewer("1.19.4+minimax.2", "1.19.4+minimax.3")).toBe(false)
  })

  test("compares base versions before build metadata", () => {
    expect(compareInstallationVersions("1.20.0+minimax.1", "1.19.9+minimax.99")).toBeGreaterThan(0)
    expect(compareInstallationVersions("1.19.4-beta.1+minimax.9", "1.19.4")).toBeLessThan(0)
    expect(compareInstallationVersions("1.19.4+minimax.1", "1.19.4")).toBeGreaterThan(0)
  })
})
