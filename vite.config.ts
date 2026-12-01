import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
// @ts-expect-error type error without @types/node package
import process from "node:process";
const host = process.env.TAURI_DEV_HOST;

export default defineConfig(({ mode }) => {
  const isDesktop = mode === "desktop";

  return {
    plugins: [react(), tailwindcss()],
    clearScreen: false,
    // The browser preview and the desktop WebView can run simultaneously.
    cacheDir: isDesktop ? "node_modules/.vite-desktop" : undefined,
    worker: {
      format: "es",
    },
    build: {
      target: ["es2021", "chrome105", "edge105", "safari15"],
    },
    server: {
      port: isDesktop ? 1422 : 1420,
      strictPort: true,
      open: false,
      host: host || false,
      warmup: isDesktop ? { clientFiles: ["./src/main.tsx", "./src/app/App.tsx"] } : undefined,
      hmr: host
        ? {
            protocol: "ws",
            host,
            port: 1421,
          }
        : undefined,
      watch: {
        ignored: ["**/src-tauri/**", "**/target/**"],
      },
    },
  };
});
