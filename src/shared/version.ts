import fs from "node:fs";

const ROOT_PACKAGE_JSON = new URL("../../package.json", import.meta.url);

export function readPackageVersion(
  packageJsonPath: string | URL = ROOT_PACKAGE_JSON,
): string | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(packageJsonPath, "utf8")) as { version?: unknown };
    return typeof parsed.version === "string" ? parsed.version : undefined;
  } catch {
    return undefined;
  }
}

export function packageVersion(packageJsonPath: string | URL = ROOT_PACKAGE_JSON): string {
  const version = readPackageVersion(packageJsonPath);
  if (!version) throw new Error("package.json version is missing.");
  return version;
}
