import { defineConfig } from "vite";

export default defineConfig({
  root: "web",
  // three.js のDRACOデコーダーは自分の位置からの相対URLでwasmを読むため、事前バンドルで場所を動かさない
  optimizeDeps: { exclude: ["three", "3d-tiles-renderer"] },
  build: { outDir: "../dist", emptyOutDir: true, chunkSizeWarningLimit: 1500 },
});
