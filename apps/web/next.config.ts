import fs from "node:fs";
import path from "node:path";
import type { NextConfig } from "next";

// Load monorepo root .env during local dev/start when platform env vars are not injected.
const rootEnvPath = path.resolve(__dirname, "../../.env");
const loadEnvFile = (process as unknown as { loadEnvFile?: (filePath: string) => void }).loadEnvFile;
if (!process.env.NEON_FUNCTION_HOST_SUFFIX && typeof loadEnvFile === "function" && fs.existsSync(rootEnvPath)) {
  loadEnvFile(rootEnvPath);
}

const nextConfig: NextConfig = {
  /* config options here */
};

export default nextConfig;
