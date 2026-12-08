import pkg from "../../package.json";

export const HARNESS_VERSION: string =
  typeof pkg.version === "string" && pkg.version.trim() ? pkg.version.trim() : "0.3.4";
