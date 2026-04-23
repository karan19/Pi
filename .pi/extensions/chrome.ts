import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { spawn } from "node:child_process";
import { join } from "node:path";

type TgUpdate = {
  update_id: number;
  message?: {
    message_id: number;
    date: number;
    text?: string;
    chat: { id: number; type: string; title?: string; username?: string; first_name?: string; last_name?: string };
    from?: { id: number; username?: string; first_name?: string; last_name?: string };
  };
};

function openChrome(url: string | undefined, onError: (err: unknown) => void) {
  const trimmed = url?.trim();
  const target = trimmed && trimmed.length > 0 ? trimmed : undefined;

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
    const child = spawn(
      "cmd",
      ["/c", "start", "", "chrome", ...(target ? [target] : [])],
      { stdio: "ignore", detached: true },
    );
    child.on("error", onError);
    child.unref();
    return;
  }

  const trySpawn = (cmd: string, args: string[]) => {
    const child = spawn(cmd, args, { stdio: "ignore", detached: true });
    child.on("error", onError);
    child.unref();
  };

  // Linux: `xdg-open` is the most portable.
  if (target) trySpawn("xdg-open", [target]);
  else {
    // Best-effort: try typical Chrome binaries.
    trySpawn("google-chrome", []);
    trySpawn("chromium", []);
  }
}

function normalizeUrl(input: string | undefined): string | undefined {
  const raw = (input ?? "").trim();
  if (!raw) return undefined;
  if (raw.startsWith("http://") || raw.startsWith("https://")) return raw;
  return `https://${raw}`;
}

function parsePageArgs(args: string | undefined): {
  url?: string;
  profile: boolean;
  newTab: boolean;
  reload: boolean;
} {
  const parts = (args ?? "").trim().split(/\s+/).filter(Boolean);
  let profile = false;
  let newTab = true;
  let reload = false;
  let url: string | undefined;

  for (const p of parts) {
    if (p === "--profile") profile = true;
    else if (p === "--new") newTab = true;
    else if (p === "--current") newTab = false;
    else if (p === "--reload") reload = true;
    else if (!p.startsWith("--") && !url) url = p;
  }

  return { url: normalizeUrl(url), profile, newTab, reload };
}

function unquoteOneLayer(s: string): string {
  const t = s.trim();
  if (t.length >= 2 && ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'")))) {
    return t.slice(1, -1);
  }
  return t;
}

function isProbablyCssSelector(s: string): boolean {
  const t = unquoteOneLayer(s);
  if (!t) return false;
  // Very rough: if it starts like a selector, treat it as one.
  return (
    t.startsWith("#") ||
    t.startsWith(".") ||
    t.startsWith("[") ||
    t.startsWith("input") ||
    t.startsWith("button") ||
    t.startsWith("a") ||
    t.startsWith("div") ||
    t.startsWith("span") ||
    t.startsWith("main") ||
    t.startsWith("article") ||
    t.startsWith("nav")
  );
}

function b64Utf8(s: string): string {
  return Buffer.from(s, "utf8").toString("base64");
}

function jsStringLiteral(s: string): string {
  return JSON.stringify(s);
}

function getEnv(name: string): string | undefined {
  const v = process.env[name];
  if (!v) return undefined;
  const t = v.trim();
  return t.length > 0 ? t : undefined;
}

function getTelegramToken(): string | undefined {
  return getEnv("PI_TELEGRAM_BOT_TOKEN") ?? getEnv("TELEGRAM_BOT_TOKEN");
}

function getTelegramChatId(): string | undefined {
  return getEnv("PI_TELEGRAM_CHAT_ID") ?? getEnv("TELEGRAM_CHAT_ID");
}

async function tgApi(
  method: string,
  params: Record<string, unknown>,
  opts: { timeoutMs: number },
): Promise<any> {
  const token = getTelegramToken();
  if (!token) {
    throw new Error(
      "Telegram not configured. Set PI_TELEGRAM_BOT_TOKEN (and PI_TELEGRAM_CHAT_ID for sending).",
    );
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), opts.timeoutMs);
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(params),
      signal: controller.signal,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data?.ok === false) {
      const desc = data?.description ? `: ${data.description}` : "";
      throw new Error(`Telegram API error (${method}) ${res.status}${desc}`);
    }
    return data;
  } finally {
    clearTimeout(timeout);
  }
}

function formatChatLabel(chat: { id: number; type: string; title?: string; username?: string; first_name?: string; last_name?: string }) {
  const name =
    chat.title ??
    (chat.username ? `@${chat.username}` : undefined) ??
    [chat.first_name, chat.last_name].filter(Boolean).join(" ") ??
    "(unknown)";
  return `${name} (${chat.type})`;
}

function extractTitle(html: string): string | undefined {
  const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  if (!m) return undefined;
  return m[1].replace(/\s+/g, " ").trim();
}

function stripHtmlToText(html: string): string {
  const noScripts = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ");
  return noScripts.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

async function fetchPageSummary(url: string) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetch(url, {
      redirect: "follow",
      signal: controller.signal,
      headers: {
        // Some sites return different HTML if UA is missing/weird.
        "user-agent": "pi-extension/visit",
      },
    });

    const finalUrl = res.url || url;
    const status = res.status;
    const contentType = res.headers.get("content-type") ?? "";
    const body = await res.text();

    const title = extractTitle(body);
    const text = stripHtmlToText(body);

    return {
      finalUrl,
      status,
      contentType,
      title,
      textPreview: text.slice(0, 600),
    };
  } finally {
    clearTimeout(timeout);
  }
}

async function execOrThrow(
  pi: ExtensionAPI,
  command: string,
  args: string[],
  opts: { timeoutMs: number; title: string },
  ctx: { ui: { notify: (msg: string, level: "info" | "error") => void } },
) {
  const result = await pi.exec(command, args, { timeout: opts.timeoutMs });
  if (result.code !== 0) {
    const detail = (result.stderr || result.stdout || "").trim();
    throw new Error(`${opts.title} failed (exit ${result.code})${detail ? `: ${detail}` : ""}`);
  }
  return result.stdout;
}

function getBrowserToolsDir(): string {
  return process.env.PI_BROWSER_TOOLS_DIR ?? join(process.env.HOME ?? "", ".pi/agent/skills/pi-skills/browser-tools");
}

async function ensureCdpChrome(pi: ExtensionAPI, profile: boolean, ctx: any) {
  const browserToolsDir = getBrowserToolsDir();
  const startPath = join(browserToolsDir, "browser-start.js");
  await execOrThrow(pi, startPath, profile ? ["--profile"] : [], { timeoutMs: 30_000, title: "browser-start" }, ctx);
}

async function cdpNav(pi: ExtensionAPI, url: string, opts: { newTab: boolean; reload: boolean }, ctx: any) {
  const browserToolsDir = getBrowserToolsDir();
  const navPath = join(browserToolsDir, "browser-nav.js");
  const navArgs: string[] = [url];
  if (opts.newTab) navArgs.push("--new");
  if (opts.reload) navArgs.push("--reload");
  await execOrThrow(pi, navPath, navArgs, { timeoutMs: 30_000, title: "browser-nav" }, ctx);
}

async function cdpEval(pi: ExtensionAPI, expr: string, ctx: any): Promise<string> {
  const browserToolsDir = getBrowserToolsDir();
  const evalPath = join(browserToolsDir, "browser-eval.js");
  return await execOrThrow(pi, evalPath, [expr], { timeoutMs: 30_000, title: "browser-eval" }, ctx);
}

type FoundElement = {
  selector: string;
  score: number;
  tag: string;
  type?: string;
  role?: string;
  name: string;
  text: string;
  href?: string;
};

function buildFindExpr(query: string, limit: number): string {
  const qB64 = b64Utf8(query);
  return `(() => {
    const decodeB64Utf8 = (b64) => {
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return new TextDecoder("utf-8").decode(bytes);
    };
    const query = decodeB64Utf8(${jsStringLiteral(qB64)}).trim().toLowerCase();
    const words = query.split(/\\s+/).filter(Boolean);

    const isVisible = (el) => {
      if (!el || !(el instanceof Element)) return false;
      const style = getComputedStyle(el);
      if (style.visibility === "hidden" || style.display === "none") return false;
      const r = el.getBoundingClientRect();
      return r.width > 2 && r.height > 2;
    };

    const elName = (el) => {
      const aria = (el.getAttribute("aria-label") || "").trim();
      const ph = (el.getAttribute("placeholder") || "").trim();
      const title = (el.getAttribute("title") || "").trim();
      const name = (el.getAttribute("name") || "").trim();
      const id = (el.getAttribute("id") || "").trim();
      const txt = (el.innerText || el.textContent || "").trim();
      return [aria, ph, title, name, id, txt].filter(Boolean).join(" ");
    };

    const cssPath = (el) => {
      if (!(el instanceof Element)) return "";
      const id = el.getAttribute("id");
      if (id) return "#" + CSS.escape(id);
      const testId = el.getAttribute("data-testid") || el.getAttribute("data-test") || el.getAttribute("data-qa");
      if (testId) return el.tagName.toLowerCase() + "[data-testid=" + JSON.stringify(testId) + "]";

      const parts = [];
      let cur = el;
      while (cur && cur.nodeType === 1) {
        const tag = cur.tagName.toLowerCase();
        if (tag === "html") break;
        if (tag === "body") { parts.unshift("body"); break; }
        const parent = cur.parentElement;
        if (!parent) break;
        const siblings = Array.from(parent.children).filter((c) => c.tagName === cur.tagName);
        const idx = siblings.indexOf(cur) + 1;
        parts.unshift(tag + ":nth-of-type(" + idx + ")");
        cur = parent;
        if (parts.length > 6) break;
      }
      return parts.join(" > ");
    };

    const candidates = Array.from(document.querySelectorAll(
      "input, textarea, button, a, [role='button'], [role='searchbox'], [contenteditable='true'], [contenteditable=''], [aria-label], [placeholder]"
    )).filter(isVisible);

    const scored = candidates.map((el) => {
      const tag = el.tagName.toLowerCase();
      const type = (el.getAttribute("type") || "").toLowerCase();
      const role = (el.getAttribute("role") || "").toLowerCase();
      const href = (el.getAttribute("href") || "").trim();

      const hay = (elName(el) + " " + (el.getAttribute("class") || "")).toLowerCase();
      let score = 0;
      for (const w of words) {
        if (!w) continue;
        if (hay.includes(w)) score += 2;
      }
      if (words.length === 0 && hay.length > 0) score += 1;

      // Bias toward likely search targets.
      if (type === "search") score += 6;
      if (role === "searchbox") score += 6;
      if (hay.includes("search")) score += 3;
      if (hay.includes("query")) score += 2;
      if (tag === "input" || tag === "textarea") score += 1;

      const selector = cssPath(el);
      const name = elName(el).slice(0, 160);
      const text = ((el.innerText || el.textContent || "") + "").trim().slice(0, 160);

      return { selector, score, tag, type, role, name, text, href: href || undefined };
    }).filter((x) => x.selector && x.score > 0);

    scored.sort((a,b) => b.score - a.score);
    const top = scored.slice(0, ${limit});
    return JSON.stringify(top);
  })()`;
}

export default function (pi: ExtensionAPI) {
  pi.registerCommand("clearui", {
    description: "Clear UI widgets/statuses created by this extension. Usage: /clearui",
    handler: async (_args, ctx) => {
      const keys = ["page", "find", "click", "type", "search", "url", "content", "visit"];
      for (const k of keys) {
        // Best-effort: Pi UI treats empty widget/status as cleared.
        ctx.ui.setWidget(k, []);
        ctx.ui.setStatus(k, "");
      }
      ctx.ui.notify("Cleared extension UI.", "info");
    },
  });

  pi.registerCommand("tg-send", {
    description:
      "Send a Telegram message via Bot API. Requires PI_TELEGRAM_BOT_TOKEN and PI_TELEGRAM_CHAT_ID. Usage: /tg-send hello",
    handler: async (args, ctx) => {
      const text = (args ?? "").trim();
      if (!text) {
        ctx.ui.notify("Usage: /tg-send <message>", "error");
        return;
      }

      const chatId = getTelegramChatId();
      if (!chatId) {
        ctx.ui.notify("Missing PI_TELEGRAM_CHAT_ID. Run /tg-chatid to find it, then set env var.", "error");
        return;
      }

      ctx.ui.setStatus("tg-send", "Sending...");
      try {
        await tgApi("sendMessage", { chat_id: chatId, text }, { timeoutMs: 15_000 });
        ctx.ui.setWidget("tg-send", [`Sent to chat_id=${chatId}`]);
        ctx.ui.setStatus("tg-send", "Ready");
      } catch (e) {
        ctx.ui.setStatus("tg-send", "Error");
        ctx.ui.notify(String(e), "error");
      }
    },
  });

  pi.registerCommand("tg-updates", {
    description:
      "Fetch recent Telegram updates for your bot. Requires PI_TELEGRAM_BOT_TOKEN. Usage: /tg-updates [--limit 10] [--offset 0]",
    handler: async (args, ctx) => {
      const raw = (args ?? "").trim();
      const limitMatch = raw.match(/--limit\s+(\d+)/);
      const offsetMatch = raw.match(/--offset\s+(\d+)/);
      const limit = limitMatch ? Math.max(1, Math.min(50, Number(limitMatch[1]))) : 10;
      const offset = offsetMatch ? Number(offsetMatch[1]) : undefined;

      ctx.ui.setStatus("tg-updates", "Fetching...");
      try {
        const data = await tgApi(
          "getUpdates",
          { limit, ...(offset !== undefined ? { offset } : {}) },
          { timeoutMs: 15_000 },
        );
        const updates = (data?.result ?? []) as TgUpdate[];
        if (!Array.isArray(updates) || updates.length === 0) {
          ctx.ui.setWidget("tg-updates", ["(no updates)"]);
          ctx.ui.setStatus("tg-updates", "Ready");
          return;
        }

        const lines = updates.slice(0, limit).map((u) => {
          const m = u.message;
          if (!m) return `update_id=${u.update_id} (no message)`;
          const from = m.from?.username ? `@${m.from.username}` : [m.from?.first_name, m.from?.last_name].filter(Boolean).join(" ");
          const chat = formatChatLabel(m.chat);
          const txt = (m.text ?? "").replace(/\s+/g, " ").slice(0, 140);
          return `update_id=${u.update_id} chat=${m.chat.id} ${chat} from=${from || "(unknown)"} text=${txt || "(non-text)"}`;
        });

        ctx.ui.setWidget("tg-updates", lines);
        ctx.ui.setStatus("tg-updates", "Ready");

        // Inject raw JSON so the model can reason about it without rereading UI text.
        pi.sendMessage(
          { customType: "telegram_updates", content: JSON.stringify(updates, null, 2), display: false },
          { deliverAs: "steer", triggerTurn: false },
        );
      } catch (e) {
        ctx.ui.setStatus("tg-updates", "Error");
        ctx.ui.notify(String(e), "error");
      }
    },
  });

  pi.registerCommand("tg-chatid", {
    description:
      "Show chat IDs seen in bot updates (DMs/groups/channels). Requires PI_TELEGRAM_BOT_TOKEN. Usage: /tg-chatid",
    handler: async (_args, ctx) => {
      ctx.ui.setStatus("tg-chatid", "Fetching...");
      try {
        const data = await tgApi("getUpdates", { limit: 50 }, { timeoutMs: 15_000 });
        const updates = (data?.result ?? []) as TgUpdate[];
        const map = new Map<number, { id: number; label: string }>();
        for (const u of updates) {
          const chat = u.message?.chat;
          if (!chat) continue;
          map.set(chat.id, { id: chat.id, label: formatChatLabel(chat) });
        }

        const chats = Array.from(map.values());
        if (chats.length === 0) {
          ctx.ui.setWidget("tg-chatid", [
            "No chats found yet.",
            "1) In Telegram, open your bot and send it a message (or add it to a group/channel and post).",
            "2) Run /tg-chatid again.",
          ]);
          ctx.ui.setStatus("tg-chatid", "Ready");
          return;
        }

        ctx.ui.setWidget(
          "tg-chatid",
          chats.map((c) => `chat_id=${c.id} ${c.label}`),
        );
        ctx.ui.setStatus("tg-chatid", "Ready");
      } catch (e) {
        ctx.ui.setStatus("tg-chatid", "Error");
        ctx.ui.notify(String(e), "error");
      }
    },
  });

  pi.registerCommand("chrome", {
    description: "Open Google Chrome (optionally with a URL). Usage: /chrome https://example.com",
    handler: async (args, ctx) => {
      ctx.ui.notify("Opening Chrome...", "info");
      openChrome(args, (e) => ctx.ui.notify(`Failed to open Chrome: ${String(e)}`, "error"));
    },
  });

  pi.registerCommand("visit", {
    description: "Open Chrome to a URL, then fetch the page HTML and show a quick summary. Usage: /visit usf.com",
    handler: async (args, ctx) => {
      const url = normalizeUrl(args);
      if (!url) {
        ctx.ui.notify("Usage: /visit <url>  (example: /visit usf.com)", "error");
        return;
      }

      ctx.ui.setStatus("visit", "Fetching...");
      ctx.ui.notify(`Opening Chrome: ${url}`, "info");
      openChrome(url, (e) => ctx.ui.notify(`Failed to open Chrome: ${String(e)}`, "error"));

      try {
        const s = await fetchPageSummary(url);
        ctx.ui.setWidget("visit", [
          `URL: ${s.finalUrl}`,
          `Status: ${s.status}`,
          `Content-Type: ${s.contentType}`,
          `Title: ${s.title ?? "(none)"}`,
          "",
          s.textPreview ? `Text preview: ${s.textPreview}` : "Text preview: (empty)",
        ]);
        ctx.ui.setStatus("visit", "Ready");
      } catch (e) {
        ctx.ui.setStatus("visit", "Error");
        ctx.ui.notify(`Visit failed: ${String(e)}`, "error");
      }
    },
  });

  pi.registerCommand("page", {
    description:
      "Load a URL in a real Chrome tab (CDP) and inject extracted markdown into the chat. Usage: /page usf.com [--profile] [--new|--current] [--reload]",
    handler: async (args, ctx) => {
      const parsed = parsePageArgs(args);
      if (!parsed.url) {
        ctx.ui.notify("Usage: /page <url> [--profile] [--new|--current] [--reload]", "error");
        return;
      }

      // Default location for the browser-tools skill. Override if your skills live elsewhere.
      const browserToolsDir = getBrowserToolsDir();
      const startPath = join(browserToolsDir, "browser-start.js");
      const navPath = join(browserToolsDir, "browser-nav.js");
      const contentPath = join(browserToolsDir, "browser-content.js");

      ctx.ui.setStatus("page", "Loading...");
      ctx.ui.setWidget("page", [`URL: ${parsed.url}`, "Starting Chrome on :9222 (CDP)..."]);

      try {
        await execOrThrow(
          pi,
          startPath,
          parsed.profile ? ["--profile"] : [],
          { timeoutMs: 30_000, title: "browser-start" },
          ctx,
        );

        const navArgs: string[] = [parsed.url];
        if (parsed.newTab) navArgs.push("--new");
        if (parsed.reload) navArgs.push("--reload");
        await execOrThrow(pi, navPath, navArgs, { timeoutMs: 30_000, title: "browser-nav" }, ctx);

        // This prints URL/Title + markdown content to stdout.
        const out = await execOrThrow(
          pi,
          contentPath,
          [parsed.url],
          { timeoutMs: 90_000, title: "browser-content" },
          ctx,
        );

        const maxChars = 30_000;
        const trimmed = out.trim();
        const injected =
          trimmed.length > maxChars ? `${trimmed.slice(0, maxChars)}\n\n...(truncated)...` : trimmed;

        // Inject into chat so the agent can read it on the next prompt.
        pi.sendMessage(
          {
            customType: "page",
            content: injected,
            display: true,
            details: { url: parsed.url, via: "browser-tools" },
          },
          { deliverAs: "steer", triggerTurn: false },
        );

        ctx.ui.setStatus("page", "Ready");
        ctx.ui.setWidget("page", [`Loaded: ${parsed.url}`, "Injected extracted content into chat."]);
      } catch (e) {
        ctx.ui.setStatus("page", "Error");
        ctx.ui.notify(String(e), "error");
      }
    },
  });

  pi.registerCommand("find", {
    description: "Find likely elements for an intent on the current page. Usage: /find search box",
    handler: async (args, ctx) => {
      const query = (args ?? "").trim();
      if (!query) {
        ctx.ui.notify("Usage: /find <what to find>  (example: /find search box)", "error");
        return;
      }

      ctx.ui.setStatus("find", "Searching...");
      try {
        await ensureCdpChrome(pi, true, ctx);
        const raw = await cdpEval(pi, buildFindExpr(query, 10), ctx);
        const json = raw.trim();
        const list = JSON.parse(json) as FoundElement[];
        if (!Array.isArray(list) || list.length === 0) {
          ctx.ui.notify("No candidates found. Try a different query.", "error");
          ctx.ui.setStatus("find", "Ready");
          return;
        }

        const lines = list.slice(0, 8).map((x, i) => {
          const label = x.name || x.text || x.selector;
          return `${i + 1}. (${x.score}) ${label}  ->  ${x.selector}`;
        });
        ctx.ui.setWidget("find", lines);
        ctx.ui.setStatus("find", "Ready");

        pi.sendMessage(
          { customType: "find", content: JSON.stringify(list, null, 2), display: true, details: { query } },
          { deliverAs: "steer", triggerTurn: false },
        );
      } catch (e) {
        ctx.ui.setStatus("find", "Error");
        ctx.ui.notify(String(e), "error");
      }
    },
  });

  pi.registerCommand("click", {
    description: "Click an element by CSS selector or intent query. Usage: /click \"search\"  OR  /click #search",
    handler: async (args, ctx) => {
      const input = unquoteOneLayer(args ?? "");
      if (!input) {
        ctx.ui.notify("Usage: /click <selector|query>", "error");
        return;
      }

      ctx.ui.setStatus("click", "Working...");
      try {
        await ensureCdpChrome(pi, true, ctx);

        let selector = input;
        if (!isProbablyCssSelector(input)) {
          const raw = await cdpEval(pi, buildFindExpr(input, 1), ctx);
          const list = JSON.parse(raw.trim()) as FoundElement[];
          selector = list?.[0]?.selector;
          if (!selector) throw new Error(`No clickable candidate found for query: ${input}`);
        }

        const selLit = jsStringLiteral(selector);
        const result = await cdpEval(
          pi,
          `(() => {
            const sel = ${selLit};
            const el = document.querySelector(sel);
            if (!el) return "not found";
            el.scrollIntoView({ block: "center", inline: "center" });
            if (typeof el.click === "function") el.click();
            else el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
            return "clicked " + sel;
          })()`,
          ctx,
        );
        ctx.ui.setWidget("click", [result.trim()]);
        ctx.ui.setStatus("click", "Ready");
      } catch (e) {
        ctx.ui.setStatus("click", "Error");
        ctx.ui.notify(String(e), "error");
      }
    },
  });

  pi.registerCommand("type", {
    description:
      "Type into an input by CSS selector or intent query. Usage: /type \"search box\" \"computer science\" [--enter]",
    handler: async (args, ctx) => {
      const a = (args ?? "").trim();
      if (!a) {
        ctx.ui.notify("Usage: /type <selector|query> <text> [--enter]", "error");
        return;
      }

      // Very simple parsing: last flag --enter, otherwise split first token as target, rest as text unless quoted.
      const enter = /\s--enter\s*$/i.test(a);
      const cleaned = a.replace(/\s--enter\s*$/i, "").trim();

      // If user used quotes, keep it simple: take first quoted chunk as target, second as text.
      const m = cleaned.match(/^"([^"]+)"\s+"([\s\S]+)"$/);
      let target: string;
      let text: string;
      if (m) {
        target = m[1];
        text = m[2];
      } else {
        const parts = cleaned.split(/\s+/);
        target = parts[0] ?? "";
        text = cleaned.slice(target.length).trim();
      }

      if (!target || !text) {
        ctx.ui.notify('Usage: /type "search box" "computer science" [--enter]', "error");
        return;
      }

      ctx.ui.setStatus("type", "Working...");
      try {
        await ensureCdpChrome(pi, true, ctx);

        const currentUrl = (await cdpEval(pi, "location.href", ctx)).trim();
        if (!currentUrl.startsWith("http://") && !currentUrl.startsWith("https://")) {
          throw new Error(
            `Active tab is not an http(s) page (${currentUrl}). Run /page <url> first so the correct tab is active.`,
          );
        }

        let selector = unquoteOneLayer(target);
        if (!isProbablyCssSelector(selector)) {
          const raw = await cdpEval(pi, buildFindExpr(selector, 1), ctx);
          const list = JSON.parse(raw.trim()) as FoundElement[];
          selector = list?.[0]?.selector;
          if (!selector) throw new Error(`No input candidate found for query: ${unquoteOneLayer(target)}`);
        }

        const selLit = jsStringLiteral(selector);
        const textLit = jsStringLiteral(text);
        const enterLit = enter ? "true" : "false";
        const result = await cdpEval(
          pi,
          `(() => {
            const sel = ${selLit};
            const value = ${textLit};
            const doEnter = ${enterLit};
            const el = document.querySelector(sel);
            if (!el) return JSON.stringify({ ok: false, reason: "not found", sel, url: location.href });
            el.scrollIntoView({ block: "center", inline: "center" });
            if (typeof el.focus === "function") el.focus();
            const isEditable = !!el.isContentEditable;
            if (isEditable) {
              el.textContent = value;
            } else if ("value" in el) {
              const proto = el.tagName === "TEXTAREA" ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
              const desc = Object.getOwnPropertyDescriptor(proto, "value");
              if (desc && typeof desc.set === "function") desc.set.call(el, value);
              else el.value = value;
            }
            el.dispatchEvent(new Event("input", { bubbles: true }));
            el.dispatchEvent(new Event("change", { bubbles: true }));
            if (doEnter) {
              const down = new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true });
              const up = new KeyboardEvent("keyup", { key: "Enter", code: "Enter", bubbles: true });
              el.dispatchEvent(down);
              el.dispatchEvent(up);
              // Try form submission too.
              const form = el.form;
              if (form && typeof form.requestSubmit === "function") form.requestSubmit();
              else if (form && typeof form.submit === "function") form.submit();
            }
            const typedValue = ("value" in el) ? el.value : (el.textContent || "");
            return JSON.stringify({ ok: true, sel, url: location.href, typedValue, entered: doEnter });
          })()`,
          ctx,
        );
        ctx.ui.setWidget("type", [result.trim()]);
        ctx.ui.setStatus("type", "Ready");
      } catch (e) {
        ctx.ui.setStatus("type", "Error");
        ctx.ui.notify(String(e), "error");
      }
    },
  });

  pi.registerCommand("search", {
    description:
      'Try to use the page search UI: finds a search box, types text, presses enter. Usage: /search "computer science" [--profile]',
    handler: async (args, ctx) => {
      const raw = (args ?? "").trim();
      if (!raw) {
        ctx.ui.notify('Usage: /search "<text>" [--profile]', "error");
        return;
      }
      const profile = raw.includes("--profile");
      const text = raw.replace(/\s--profile\s*/g, "").trim().replace(/^"|"$/g, "");
      if (!text) {
        ctx.ui.notify('Usage: /search "<text>" [--profile]', "error");
        return;
      }

      ctx.ui.setStatus("search", "Working...");
      try {
        await ensureCdpChrome(pi, profile, ctx);
        // Find best search box candidate and type.
        const rawFind = await cdpEval(pi, buildFindExpr("search box", 1), ctx);
        const list = JSON.parse(rawFind.trim()) as FoundElement[];
        const selector = list?.[0]?.selector;
        if (!selector) throw new Error("Couldn't find a search box on the current page.");

        const selLit = jsStringLiteral(selector);
        const textLit = jsStringLiteral(text);
        await cdpEval(
          pi,
          `(() => {
            const sel = ${selLit};
            const value = ${textLit};
            const el = document.querySelector(sel);
            if (!el) return "not found";
            el.scrollIntoView({ block: "center", inline: "center" });
            if (typeof el.focus === "function") el.focus();
            if ("value" in el) el.value = value;
            else el.textContent = value;
            el.dispatchEvent(new Event("input", { bubbles: true }));
            el.dispatchEvent(new Event("change", { bubbles: true }));
            const down = new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true });
            const up = new KeyboardEvent("keyup", { key: "Enter", code: "Enter", bubbles: true });
            el.dispatchEvent(down);
            el.dispatchEvent(up);
            const form = el.form;
            if (form && typeof form.requestSubmit === "function") form.requestSubmit();
            return "submitted search via " + sel;
          })()`,
          ctx,
        );

        ctx.ui.setWidget("search", [`Search submitted: ${text}`, `Search box: ${selector}`]);
        ctx.ui.setStatus("search", "Ready");
      } catch (e) {
        ctx.ui.setStatus("search", "Error");
        ctx.ui.notify(String(e), "error");
      }
    },
  });

  pi.registerCommand("url", {
    description: "Show the current page URL + title from the CDP-controlled Chrome tab. Usage: /url",
    handler: async (_args, ctx) => {
      ctx.ui.setStatus("url", "Working...");
      try {
        await ensureCdpChrome(pi, true, ctx);
        const raw = await cdpEval(
          pi,
          `(() => JSON.stringify({ url: location.href, title: document.title }))()`,
          ctx,
        );
        const s = raw.trim();
        ctx.ui.setWidget("url", [s]);
        ctx.ui.setStatus("url", "Ready");
      } catch (e) {
        ctx.ui.setStatus("url", "Error");
        ctx.ui.notify(String(e), "error");
      }
    },
  });

  pi.registerCommand("content", {
    description:
      "Extract readable markdown from the currently loaded tab and inject into chat. Usage: /content [--profile]",
    handler: async (args, ctx) => {
      const profile = (args ?? "").includes("--profile");
      ctx.ui.setStatus("content", "Working...");
      try {
        await ensureCdpChrome(pi, profile, ctx);
        const raw = await cdpEval(pi, "location.href", ctx);
        const url = String(raw).trim();
        if (!url.startsWith("http://") && !url.startsWith("https://")) {
          throw new Error(`Current tab URL is not http(s): ${url}`);
        }

        const browserToolsDir = getBrowserToolsDir();
        const contentPath = join(browserToolsDir, "browser-content.js");
        const out = await execOrThrow(
          pi,
          contentPath,
          [url],
          { timeoutMs: 90_000, title: "browser-content" },
          ctx,
        );

        const maxChars = 30_000;
        const trimmed = out.trim();
        const injected =
          trimmed.length > maxChars ? `${trimmed.slice(0, maxChars)}\n\n...(truncated)...` : trimmed;

        pi.sendMessage(
          {
            customType: "page",
            content: injected,
            display: true,
            details: { url, via: "browser-tools", source: "content" },
          },
          { deliverAs: "steer", triggerTurn: false },
        );

        ctx.ui.setWidget("content", [`Extracted: ${url}`, "Injected extracted content into chat."]);
        ctx.ui.setStatus("content", "Ready");
      } catch (e) {
        ctx.ui.setStatus("content", "Error");
        ctx.ui.notify(String(e), "error");
      }
    },
  });
}
