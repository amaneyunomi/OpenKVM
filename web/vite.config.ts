import { loadEnv } from "vite";
import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, ".", ["VITE_API_TARGET", "OPENKVM_API_PORT"]);
  const apiTarget =
    env.VITE_API_TARGET || `http://127.0.0.1:${env.OPENKVM_API_PORT || "8080"}`;

  return {
    plugins: [react()],
    build: {
      target: "es2022",
      rollupOptions: {
        output: {
          manualChunks: {
            mui: ["@mui/material", "@emotion/react", "@emotion/styled"],
          },
        },
      },
    },
    optimizeDeps: { exclude: ["@novnc/novnc"] },
    server: {
      port: 9000,
      proxy: {
        "/v1": {
          target: apiTarget,
          ws: true,
        },
        "/healthz": {
          target: apiTarget,
          changeOrigin: true,
        },
      },
    },
    test: {
      environment: "jsdom",
      globals: true,
      setupFiles: ["./src/test/setup.ts"],
      css: false,
    },
  };
});
