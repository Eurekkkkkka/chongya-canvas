import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "node:path";
import pkg from "./package.json" with { type: "json" };
// 字体不内联成 data 地址：内容安全策略只放行本地文件
export default defineConfig({ build: { assetsInlineLimit: (file) => (file.endsWith(".woff2") ? false : undefined) }, define: { __APP_VERSION__: JSON.stringify(pkg.version) }, plugins: [react(), tailwindcss()], resolve: { alias: { "@": path.resolve(import.meta.dirname, "src") } } });
