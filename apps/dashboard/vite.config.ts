import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// The dashboard calls the API on its own origin. In development and preview the Vite proxy
// forwards /v1 to the local API, so no CORS change is needed; a deployment behind another
// origin points VITE_MUXPAY_API_URL at an API that allow-lists the dashboard origin.
const API_PROXY_TARGET = "http://127.0.0.1:3000";

const proxy = {
  "/v1": { target: API_PROXY_TARGET, changeOrigin: false },
  // The overview reads the indexer lag from the public readiness probe.
  "/health": { target: API_PROXY_TARGET, changeOrigin: false },
};

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: { port: 5173, proxy },
  preview: { port: 4173, proxy },
});
