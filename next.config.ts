import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import type { NextConfig } from "next";

const rootDir = path.dirname(fileURLToPath(import.meta.url));
const isPdfkitSymlink = (() => {
  try {
    return fs.lstatSync(path.join(rootDir, "node_modules", "pdfkit")).isSymbolicLink();
  } catch {
    return false;
  }
})();

const nextConfig: NextConfig = {
  output: "standalone",
  outputFileTracingRoot: rootDir,
  outputFileTracingIncludes: {
    "/**": isPdfkitSymlink
      ? [
          "./node_modules/.pnpm/pdfkit*/node_modules/pdfkit/js/standard-fonts/**/*",
          "./node_modules/.pnpm/pdfkit*/node_modules/pdfkit/js/data/**/*",
        ]
      : [
          "./node_modules/pdfkit/js/standard-fonts/**/*",
          "./node_modules/pdfkit/js/data/**/*",
        ],
  },
  serverExternalPackages: ["better-sqlite3", "archiver", "pdfkit", "ffmpeg-static", "ffprobe-static"],
  images: {
    unoptimized: true,
  },
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "SAMEORIGIN" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
        ],
      },
    ];
  },
};

export default nextConfig;
