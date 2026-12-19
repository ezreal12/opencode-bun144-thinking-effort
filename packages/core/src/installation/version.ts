declare global {
  const OPENCODE_VERSION: string
  const OPENCODE_CHANNEL: string
}

export const InstallationVersion = typeof OPENCODE_VERSION === "string" ? OPENCODE_VERSION : "local"
export const InstallationChannel = typeof OPENCODE_CHANNEL === "string" ? OPENCODE_CHANNEL : "local"
export const InstallationLocal = InstallationChannel === "local"

function parseVersion(value: string) {
  const normalized = value.trim().replace(/^v/, "")
  const plus = normalized.indexOf("+")
  const withoutBuild = plus === -1 ? normalized : normalized.slice(0, plus)
  const build = plus === -1 ? [] : normalized.slice(plus + 1).split(".")
  const dash = withoutBuild.indexOf("-")
  const core = dash === -1 ? withoutBuild : withoutBuild.slice(0, dash)
  const prerelease = dash === -1 ? [] : withoutBuild.slice(dash + 1).split(".")
  return {
    core: core.split(".").map((part) => {
      const number = Number.parseInt(part, 10)
      return Number.isFinite(number) ? number : 0
    }),
    prerelease,
    build,
  }
}

function compareIdentifier(left: string, right: string) {
  const leftNumber = /^\d+$/.test(left) ? Number(left) : undefined
  const rightNumber = /^\d+$/.test(right) ? Number(right) : undefined
  if (leftNumber !== undefined && rightNumber !== undefined) return leftNumber - rightNumber
  if (leftNumber !== undefined) return -1
  if (rightNumber !== undefined) return 1
  return left < right ? -1 : left > right ? 1 : 0
}

function compareIdentifiers(left: string[], right: string[], missing: "zero" | "shorter") {
  const length = Math.max(left.length, right.length)
  for (let index = 0; index < length; index++) {
    const a = left[index]
    const b = right[index]
    if (a === undefined && b === undefined) return 0
    if (a === undefined) return missing === "zero" ? -Number(b) : -1
    if (b === undefined) return missing === "zero" ? Number(a) : 1
    const difference = compareIdentifier(a, b)
    if (difference !== 0) return difference
  }
  return 0
}

/**
 * Compare installation versions including the `+minimax.N` build channel suffix.
 * Build metadata is ignored by strict semver precedence, but the MiniMax fork uses it
 * as the release counter, so it must participate in hub/version decisions.
 */
export function compareInstallationVersions(left: string, right: string): number {
  const a = parseVersion(left)
  const b = parseVersion(right)
  const core = compareIdentifiers(a.core.map(String), b.core.map(String), "zero")
  if (core !== 0) return core
  if (a.prerelease.length === 0 && b.prerelease.length > 0) return 1
  if (a.prerelease.length > 0 && b.prerelease.length === 0) return -1
  const prerelease = compareIdentifiers(a.prerelease, b.prerelease, "shorter")
  if (prerelease !== 0) return prerelease
  return compareIdentifiers(a.build, b.build, "shorter")
}

export function isVersionNewer(candidate: string, current: string): boolean {
  return compareInstallationVersions(candidate, current) > 0
}
