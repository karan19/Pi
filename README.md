# Pi Setup (Ollama + Browser Automation + Telegram Bridge)

This folder contains:
- A canonical Pi models config: `./pi-agent/models.json`
- A Pi extension with browser + Telegram helpers: `./.pi/extensions/chrome.ts`
- A script to install that extension globally: `./install-pi-extension.sh`
- A Telegram bridge that lets you chat with Pi from Telegram: `./telegram-pi-bridge.mjs`

## 1) Local Ollama Models In Pi

Pi talks to local Ollama through Ollama's OpenAI-compatible endpoint at `http://localhost:11434/v1`.

1) Start Ollama and pull a model:

```sh
ollama pull llama3.2
```

2) Point Pi at this repo's `models.json` (Pi reads models from `~/.pi/agent/models.json`):

```sh
mkdir -p ~/.pi/agent
ln -sf "/Users/karan/workspace/Pi/pi-agent/models.json" ~/.pi/agent/models.json
```

3) Run Pi:

```sh
cd "/Users/karan/workspace/Pi"
pi
```

If you want the extension commands available regardless of where you start `pi`:

```sh
/Users/karan/workspace/Pi/install-pi-extension.sh
```

## 2) Browser Automation Commands In Pi

The extension uses the `browser-tools` skill (Chrome DevTools Protocol on `localhost:9222`) to load pages and extract readable text.

One-time install (if needed):

```sh
cd ~/.pi/agent/skills/pi-skills/browser-tools
npm install
```

Inside Pi (after `/reload`):
- `/page <url> [--profile]` loads the URL in a real Chrome tab and injects extracted markdown into the chat
- `/content` re-extracts the current tab and injects markdown into the chat
- `/url` prints the current tab `{url,title}` (useful to confirm navigation happened)
- `/find <intent>` finds likely elements on the current page (search box, button, etc.) and shows selectors
- `/click <selector|query>` clicks by selector or by intent text
- `/type "<selector|query>" "<text>" [--enter]` types and optionally presses Enter (uses native setters for React-style inputs)
- `/search "<text>"` best-effort search submit (heuristic)
- `/chrome [url]` opens Google Chrome (non-CDP, just launches the app)
- `/clearui` clears the status/widgets created by this extension

If CDP extraction fails on a site:
- Some sites (Medium/Cloudflare, etc.) may require you to complete the challenge once in the controlled Chrome window, then rerun `/content`.

If your skills directory isn't the default, you can point the extension to browser-tools:

```sh
export PI_BROWSER_TOOLS_DIR="/path/to/pi-skills/browser-tools"
```

## 3) Telegram (Chat With Pi From Telegram Like A Normal Session)

This is a long-running bridge process on your Mac. Each Telegram chat gets its own persistent Pi session under:
`/tmp/pi-telegram-sessions/<chat_id>`.

1) Create a Telegram bot with `@BotFather` and copy the token.

2) Start the bridge:

```sh
export PI_TELEGRAM_BOT_TOKEN="123456:ABCDEF..."
# Strongly recommended safety: restrict which chats can control your local Pi.
export PI_TELEGRAM_ALLOWED_CHAT_IDS="123456789"

node /Users/karan/workspace/Pi/telegram-pi-bridge.mjs
```

3) In Telegram, DM your bot:
- `/start` shows bridge commands
- Send any message to chat with Pi normally
- `/new` starts a fresh Pi session for that Telegram chat

Telegram macros implemented by the bridge (these open Chrome on the Mac running the bridge and reply with extracted text):
- `/web <url>` (example: `/web usf.com`)
- `/search <query>` (example: `/search usf computer science`)

If Pi replies with `Pi error: Connection error.`:
- Your Pi provider/model isn't reachable (common if Ollama isn't running). You can force the bridge's provider/model:

```sh
export PI_PROVIDER="ollama"
export PI_MODEL="ollama/llama3.2"
node /Users/karan/workspace/Pi/telegram-pi-bridge.mjs
```
