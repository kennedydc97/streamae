import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const root = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      "@streamae/shared": path.resolve(root, "../../packages/shared/src/index.ts"),
    },
  },
  server: {
    host: true,
    port: 5173,
    proxy: {
      "/ws": {
        target: "http://127.0.0.1:8787",
        ws: true,
      },
    },
  },
  preview: {
    host: true,
    port: 5173,
  },
});
