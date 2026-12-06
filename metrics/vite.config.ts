import { defineConfig } from "vite";
import type { Plugin } from "vite";
import tailwindcss from "@tailwindcss/vite";
import { execFile } from "node:child_process";

const SSH_HOST = "tihav@vektor";
const REMOTE_LOG_PATH = "vektor.log";

// The log file only exists on the remote box, so the browser can't read it —
// this shells out to `ssh` server-side (dev-server only, see configureServer)
// and hands the tail back as JSON.
function sshLogTailPlugin(): Plugin {
  return {
    name: "ssh-log-tail",
    configureServer(server) {
      server.middlewares.use("/logs-api/tail", (req, res) => {
        const url = new URL(req.url ?? "/", "http://localhost");
        const requested = Number(url.searchParams.get("n"));
        const n = Number.isFinite(requested) && requested > 0 ? Math.min(Math.floor(requested), 2000) : 500;

        execFile(
          "ssh",
          ["-o", "BatchMode=yes", "-o", "ConnectTimeout=5", SSH_HOST, `tail -n ${n} ${REMOTE_LOG_PATH}`],
          { timeout: 8000, maxBuffer: 5 * 1024 * 1024 },
          (error, stdout, stderr) => {
            res.setHeader("Content-Type", "application/json");
            if (error) {
              res.statusCode = 502;
              res.end(JSON.stringify({ error: stderr?.toString() || error.message }));
              return;
            }
            const lines = stdout.split("\n").filter((line) => line.length > 0);
            res.end(JSON.stringify({ lines, fetchedAt: Date.now() }));
          },
        );
      });
    },
  };
}

// Prometheus at debian.luckydye.de:9090 is plain HTTP and sends no CORS
// headers, so the browser can't call it directly. The dev server proxies
// /prom-api/* to it server-side, which sidesteps both CORS and mixed-content.
export default defineConfig({
  root: "src",
  plugins: [tailwindcss(), sshLogTailPlugin()],
  server: {
    proxy: {
      "/prom-api": {
        target: "http://debian:9090",
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/prom-api/, ""),
      },
    },
  },
  build: {
    outDir: "../dist",
    emptyOutDir: true,
  },
});
