import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { spawn } from "node:child_process";

function openChrome(url: string | undefined, onError: (err: unknown) => void) {
  const trimmed = url?.trim();
  const target = trimmed && trimmed.length > 0 ? trimmed : undefined;

  // Best-effort, fire-and-forget. If Chrome isn't installed, the spawn will error.
  if (process.platform === "darwin") {
    const child = spawn("open", target ? ["-a", "Google Chrome", target] : ["-a", "Google Chrome"], {
      stdio: "ignore",
      detached: true,
    });
    child.on("error", onError);
    child.unref();
    return;
  }

  if (process.platform === "win32") {
    // `start` is a cmd.exe builtin. Empty title "" avoids treating the URL as the title.
    const child = spawn(
      "cmd",
      ["/c", "start", "", "chrome", ...(target ? [target] : [])],
      { stdio: "ignore", detached: true },
    );
    child.on("error", onError);
    child.unref();
    return;
  }

  // Linux: prefer a Chrome/Chromium binary; fall back to xdg-open if a URL is provided.
  const trySpawn = (cmd: string, args: string[]) => {
    const child = spawn(cmd, args, { stdio: "ignore", detached: true });
    child.on("error", onError);
    child.unref();
  };

  // spawn() doesn't throw on ENOENT; it emits "error". We still try common commands in order.
  trySpawn("google-chrome", target ? [target] : []);
  trySpawn("chromium", target ? [target] : []);
  if (target) trySpawn("xdg-open", [target]);
}

export default function (pi: ExtensionAPI) {
  pi.registerCommand("chrome", {
    description: "Open Google Chrome (optionally with a URL). Usage: /chrome https://example.com",
    handler: async (args, ctx) => {
      ctx.ui.notify("Opening Chrome...", "info");
      openChrome(args, (e) => ctx.ui.notify(`Failed to open Chrome: ${String(e)}`, "error"));
    },
  });
}
