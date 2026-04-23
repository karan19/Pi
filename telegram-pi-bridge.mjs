#!/usr/bin/env node
/**
 * Telegram <-> pi bridge (Bot API + official Pi RpcClient).
 *
 * Requirements:
 * - `pi` on PATH (installed via @mariozechner/pi-coding-agent)
 * - env: PI_TELEGRAM_BOT_TOKEN
 *
 * Optional:
 * - PI_TELEGRAM_ALLOWED_CHAT_IDS="123,456" (recommended)
 * - PI_TELEGRAM_POLL_MS=1000
 * - PI_SESSION_DIR_BASE="/tmp/pi-telegram-sessions" (default)
 * - PI_CLI_PATH="/path/to/@mariozechner/pi-coding-agent/dist/cli.js" (override)
 * - PI_PROVIDER / PI_MODEL (force provider/model for the RPC agent)
 */

import { execSync } from "node:child_process";
import { mkdirSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { spawn } from "node:child_process";

const BOT_TOKEN = (process.env.PI_TELEGRAM_BOT_TOKEN ?? process.env.TELEGRAM_BOT_TOKEN ?? "").trim();
if (!BOT_TOKEN) {
  console.error("Missing PI_TELEGRAM_BOT_TOKEN (or TELEGRAM_BOT_TOKEN).");
  process.exit(1);
}

const POLL_MS = Number(process.env.PI_TELEGRAM_POLL_MS ?? "1000");
const SESSION_DIR_BASE = process.env.PI_SESSION_DIR_BASE ?? "/tmp/pi-telegram-sessions";

const allowedChatIds = new Set(
  (process.env.PI_TELEGRAM_ALLOWED_CHAT_IDS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
);

function isAllowedChat(chatId) {
  // If not configured, allow all. For safety, configure allowed chat ids.
  return allowedChatIds.size === 0 || allowedChatIds.has(String(chatId));
}

async function tgCall(method, params) {
  const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(params),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data?.ok === false) {
    const desc = data?.description ? `: ${data.description}` : "";
    throw new Error(`Telegram API error (${method}) ${res.status}${desc}`);
  }
  return data.result;
}

async function tgSend(chatId, text, replyToMessageId) {
  const chunks = chunkTelegram(text, 3500);
  let first = true;
  for (const c of chunks) {
    await tgCall("sendMessage", {
      chat_id: chatId,
      text: c,
      ...(first && replyToMessageId ? { reply_to_message_id: replyToMessageId } : {}),
      disable_web_page_preview: true,
    });
    first = false;
  }
}

function chunkTelegram(text, maxLen) {
  const t = (text ?? "").toString();
  if (t.length <= maxLen) return [t];
  const out = [];
  let i = 0;
  while (i < t.length) {
    out.push(t.slice(i, i + maxLen));
    i += maxLen;
  }
  return out;
}

function resolvePiCliPath() {
  const override = (process.env.PI_CLI_PATH ?? "").trim();
  if (override) return override;
  // `pi` is a symlink to dist/cli.js in the global install.
  const piBin = execSync("which pi", { encoding: "utf8" }).trim();
  return realpathSync(piBin);
}

const PI_CLI_PATH = resolvePiCliPath();

async function loadRpcClientClass() {
  // Load RpcClient from the same installed bundle as the CLI path.
  const modPath = join(dirname(PI_CLI_PATH), "modes/rpc/rpc-client.js");
  const mod = await import(pathToFileURL(modPath).toString());
  if (!mod?.RpcClient) throw new Error(`Failed to load RpcClient from ${modPath}`);
  return mod.RpcClient;
}

const RpcClient = await loadRpcClientClass();

// One RpcClient per chat. Keeps state like "normal pi chat".
const sessions = new Map(); // chatId -> { client, buffer, pendingReplyTo, lastUserMessageId, unsubscribe }

function browserToolsDir() {
  return process.env.PI_BROWSER_TOOLS_DIR ?? join(process.env.HOME ?? "", ".pi/agent/skills/pi-skills/browser-tools");
}

function normalizeUrl(raw) {
  const t = String(raw ?? "").trim();
  if (!t) return null;
  if (t.startsWith("http://") || t.startsWith("https://")) return t;
  return `https://${t}`;
}

async function runCmd(cmd, args, { timeoutMs } = { timeoutMs: 60_000 }) {
  return await new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`Command timed out: ${cmd} ${args.join(" ")}`));
    }, timeoutMs);
    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

async function webExtract(url, { profile } = { profile: true }) {
  const dir = browserToolsDir();
  const start = join(dir, "browser-start.js");
  const nav = join(dir, "browser-nav.js");
  const content = join(dir, "browser-content.js");

  const startRes = await runCmd(start, profile ? ["--profile"] : [], { timeoutMs: 30_000 });
  if (startRes.code !== 0) throw new Error(`browser-start failed: ${startRes.stderr || startRes.stdout}`);

  const navRes = await runCmd(nav, [url, "--new"], { timeoutMs: 30_000 });
  if (navRes.code !== 0) throw new Error(`browser-nav failed: ${navRes.stderr || navRes.stdout}`);

  const contentRes = await runCmd(content, [url], { timeoutMs: 90_000 });
  if (contentRes.code !== 0) throw new Error(`browser-content failed: ${contentRes.stderr || contentRes.stdout}`);

  return contentRes.stdout.trim();
}

function ensureSession(chatId) {
  const existing = sessions.get(chatId);
  if (existing) return existing;

  const sessionDir = join(SESSION_DIR_BASE, String(chatId));
  mkdirSync(sessionDir, { recursive: true });

  const client = new RpcClient({
    cliPath: PI_CLI_PATH,
    env: process.env,
    args: ["--session-dir", sessionDir],
    ...(process.env.PI_PROVIDER ? { provider: process.env.PI_PROVIDER } : {}),
    ...(process.env.PI_MODEL ? { model: process.env.PI_MODEL } : {}),
  });

  const state = {
    client,
    buffer: "",
    pendingReplyTo: undefined,
    lastUserMessageId: undefined,
    unsubscribe: undefined,
  };

  // Start the RPC agent and subscribe to events.
  client.start().then(() => {
    state.unsubscribe = client.onEvent((ev) => {
      // If assistant fails early, the error shows up on message_start with errorMessage.
      if (ev?.type === "message_start" && ev?.message?.role === "assistant" && ev?.message?.errorMessage) {
        const replyTo = state.pendingReplyTo ?? state.lastUserMessageId;
        tgSend(chatId, `Pi error: ${ev.message.errorMessage}`, replyTo).catch((e) =>
          console.error(`[tg send ${chatId}] ${String(e)}`),
        );
        state.pendingReplyTo = undefined;
        return;
      }

      const a = ev?.assistantMessageEvent;
      if (a?.type === "text_delta" && typeof a.delta === "string") {
        state.buffer += a.delta;
      }

      // Send when assistant message ends (preferred).
      if (ev?.type === "message_end" && ev?.message?.role === "assistant") {
        const msgText = extractAssistantText(ev.message) ?? (state.buffer.trim() || null);
        state.buffer = "";
        if (msgText && msgText.trim().length > 0) {
          const replyTo = state.pendingReplyTo ?? state.lastUserMessageId;
          state.pendingReplyTo = undefined;
          tgSend(chatId, msgText.trim(), replyTo).catch((e) => console.error(`[tg send ${chatId}] ${String(e)}`));
        }
      }
    });
  }).catch((e) => {
    console.error(`[pi rpc start ${chatId}] ${String(e)}`);
  });

  sessions.set(chatId, state);
  return state;
}

async function piPrompt(chatId, text, replyToMessageId) {
  const s = ensureSession(chatId);
  s.pendingReplyTo = replyToMessageId;
  s.lastUserMessageId = replyToMessageId;

  // Use official state + steer/follow-up semantics.
  const state = await s.client.getState().catch(() => null);
  if (state?.isStreaming) {
    await s.client.steer(text).catch((e) => {
      console.error(`[pi steer ${chatId}] ${String(e)} stderr=${s.client.getStderr?.() ?? ""}`);
    });
  } else {
    await s.client.prompt(text).catch((e) => {
      console.error(`[pi prompt ${chatId}] ${String(e)} stderr=${s.client.getStderr?.() ?? ""}`);
    });
  }
}

function extractAssistantText(message) {
  if (!message) return null;
  if (typeof message.errorMessage === "string" && message.errorMessage.trim()) {
    return `Pi error: ${message.errorMessage.trim()}`;
  }
  const content = message.content;
  if (!Array.isArray(content)) return null;
  const texts = [];
  for (const c of content) {
    if (c?.type === "text" && typeof c.text === "string") texts.push(c.text);
  }
  const joined = texts.join("");
  return joined.trim().length > 0 ? joined : null;
}

async function handleUpdate(u) {
  const msg = u?.message;
  if (!msg?.chat?.id) return;
  const chatId = msg.chat.id;
  if (!isAllowedChat(chatId)) return;
  const text = (msg.text ?? "").trim();
  if (!text) return;

  // Simple bot commands.
  if (text === "/start") {
    await tgSend(
      chatId,
      [
        "Connected to pi.",
        "Send any message and I'll forward it into a persistent pi session for this chat.",
        "",
        "Commands:",
        "/new - start a fresh pi session for this chat",
        "/web <url> - open URL in controlled Chrome and extract readable content",
        "/search <query> - DuckDuckGo search and extract results",
      ].join("\n"),
      msg.message_id,
    );
    return;
  }

  if (text === "/new") {
    const existing = sessions.get(chatId);
    if (existing) {
      existing.unsubscribe?.();
      await existing.client.stop().catch(() => {});
      sessions.delete(chatId);
    }
    ensureSession(chatId);
    await tgSend(chatId, "Started a new pi session for this chat.", msg.message_id);
    return;
  }

  // Telegram-side browser macros (these don't rely on Pi slash commands).
  if (text.startsWith("/web ")) {
    const url = normalizeUrl(text.slice("/web ".length));
    if (!url) {
      await tgSend(chatId, "Usage: /web <url>  (example: /web https://usf.com)", msg.message_id);
      return;
    }
    try {
      const extracted = await webExtract(url, { profile: true });
      await tgSend(chatId, extracted || "(empty)", msg.message_id);
    } catch (e) {
      await tgSend(chatId, `Web extract failed: ${String(e)}`, msg.message_id);
    }
    return;
  }

  if (text.startsWith("/search ")) {
    const q = text.slice("/search ".length).trim();
    if (!q) {
      await tgSend(chatId, 'Usage: /search <query>  (example: /search "usf computer science")', msg.message_id);
      return;
    }
    const url = `https://duckduckgo.com/?q=${encodeURIComponent(q)}`;
    try {
      const extracted = await webExtract(url, { profile: true });
      await tgSend(chatId, extracted || "(empty)", msg.message_id);
    } catch (e) {
      await tgSend(chatId, `Search failed: ${String(e)}`, msg.message_id);
    }
    return;
  }

  await piPrompt(chatId, text, msg.message_id);
}

async function loop() {
  console.log(`Telegram<->pi bridge running. Session dir base: ${SESSION_DIR_BASE}`);
  console.log(`Using pi CLI: ${PI_CLI_PATH}`);
  console.log(
    allowedChatIds.size > 0
      ? `Allowed chats: ${Array.from(allowedChatIds).join(", ")}`
      : "Warning: PI_TELEGRAM_ALLOWED_CHAT_IDS not set; allowing all chats that can message the bot.",
  );

  let offset = 0;
  while (true) {
    try {
      const updates = await tgCall("getUpdates", { timeout: 10, offset, allowed_updates: ["message"] });
      if (Array.isArray(updates) && updates.length > 0) {
        for (const u of updates) {
          offset = Math.max(offset, (u.update_id ?? 0) + 1);
          await handleUpdate(u);
        }
      }
    } catch (e) {
      console.error(`[poll] ${String(e)}`);
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

await loop();
