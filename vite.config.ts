import { defineConfig } from "vite";
import react from "@vitejs/plugin-react-swc";
import path from "path";
import { importedSkillsPlugin } from "./src/constants/imported-skills-plugin";
import { designSystemAssetsPlugin } from "./src/design-systems/assets-plugin";
import { builtinPackagesPlugin } from "./src/builtins/assets-plugin";

// https://vitejs.dev/config/
export default defineConfig(() => ({
  server: {
    host: "0.0.0.0",
    port: 3000,
    allowedHosts: true as const,
    watch: {
      ignored: ["**/.agents/**", "**/.aistudio/**", "**/dist/**", "**/data/**"],
    },
  },
  plugins: [importedSkillsPlugin(), designSystemAssetsPlugin(), builtinPackagesPlugin(), react()],
  optimizeDeps: {
    entries: ["index.html"],
    include: ["react", "react-dom", "react/jsx-runtime", "react/jsx-dev-runtime"],
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
      react: path.resolve(__dirname, "./node_modules/react"),
      "react-dom": path.resolve(__dirname, "./node_modules/react-dom"),
      "motion/react": "framer-motion",
    },
    dedupe: ["react", "react-dom", "framer-motion"],
  },
  build: {
    rollupOptions: {
      output: {
        manualChunks: {
          react: ["react", "react-dom", "react-router-dom"],
          // Supabase and Recharts are intentionally not pinned to named chunks:
          // they are only reachable through lazy routes, so pinning them adds
          // unnecessary eager modulepreloads on first paint.
          ui: ["@radix-ui/react-dialog", "@radix-ui/react-dropdown-menu", "framer-motion"],
        },
      },
    },
  },
}));
