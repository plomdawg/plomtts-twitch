import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  // Served by Fastify from public/app, so every asset URL must be /app/-rooted.
  base: "/app/",
  build: {
    outDir: "../public/app",
    emptyOutDir: true,
  },
  server: {
    // `npm run dev` in web/ proxies the API to the container so the SPA can be
    // iterated on with HMR against real data.
    proxy: { "/api": "http://127.0.0.1:8782" },
  },
});
