import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

export const DIST_PACKAGE_JSON = {
  type: "module",
  imports: {
    "#src/*": "./*.js",
  },
} as const;

export function emitDistPackageJson(outDir = "dist"): string {
  const dir = path.resolve(outDir);
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, "package.json");
  fs.writeFileSync(target, `${JSON.stringify(DIST_PACKAGE_JSON, null, 2)}\n`, "utf8");
  return target;
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      outDir: { type: "string", default: "dist" },
    },
    strict: true,
  });
  emitDistPackageJson(values.outDir);
}
