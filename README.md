![SSHIFT Logo](media/logo.jpg)

# SSHIFT - Web-based SSH/SFTP Terminal Client for the AI Stack

[![Website](https://img.shields.io/badge/website-getsshift.dev-blue.svg)](https://getsshift.dev)
[![Documentation](https://img.shields.io/badge/docs-GitHub%20Pages-blue.svg)](https://lethevimlet.github.io/sshift/)
[![npm version](https://img.shields.io/npm/v/@lethevimlet/sshift.svg)](https://www.npmjs.com/package/@lethevimlet/sshift)
[![Docker](https://img.shields.io/badge/Docker-ghcr.io/lethevimlet/sshift-blue.svg)](https://github.com/lethevimlet/sshift/pkgs/container/sshift)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Socket Badge](https://badge.socket.dev/npm/package/@lethevimlet/sshift)](https://socket.dev/npm/package/@lethevimlet/sshift)

A modern, responsive web-based SSH and SFTP terminal client built with Node.js, Express, and xterm.js. Designed for the AI coding workflow — featuring tab flash notifications that alert you when AI tools like OpenCode or Claude are waiting for your input, so you never miss a prompt while multitasking. Also features excellent TUI support, tabbed sessions, bookmarks, and mobile-friendly design.

## 📸 Screenshots

<div align="center">
  <img src="media/desktop_light.png" alt="SSHIFT Desktop (Light)" width="45%">
  <img src="media/desktop_dark.png" alt="SSHIFT Desktop (Dark)" width="45%">
</div>
<br>
<div align="center">
  <img src="media/mobile.png" alt="SSHIFT Mobile" width="30%">
</div>

## ✨ Features

- 🔐 **SSH Terminal** - Full xterm.js emulation with TUI support (vim, nano, htop, tmux)
- 📁 **SFTP Browser** - File manager interface with upload/download
- 🔗 **Persistent Sessions** - Background SSH sessions stay alive even while browsing, and [when sshift updates or restarts](docs/installation.md#sessions-during-updates-and-restarts)
- 🔗 **Clickable Links** - Click or tap a web address in the terminal to open it in a new tab
- 🤖 **AI Attention Alerts** - Tab flash notifications when AI tools (OpenCode, Claude) need your input
- 🗂️ **Tabbed Interface** - Multiple concurrent sessions
- 🔖 **Bookmarks** - Save connection details for quick access
- 🔒 **Password Protection** - Optional password lock for app access
- ⌨️ **Mobile-Friendly** - Special keys popup for mobile devices
- 🎨 **Modern UI** - Configurable light/dark themes, accent colors, terminal color schemes, fully responsive

## 🚀 Quick Start

**Linux/macOS:**
```bash
curl -fsSL https://raw.githubusercontent.com/lethevimlet/sshift/main/sshift-install.sh | bash
```

**Windows PowerShell (Admin):**
```powershell
Invoke-Expression (Invoke-WebRequest -Uri "https://raw.githubusercontent.com/lethevimlet/sshift/main/sshift-install.ps1" -UseBasicParsing).Content
```

The installer handles Node.js, npm, autostart, and HTTPS config automatically. The application will be available at `https://localhost:8022`

Alternatively, install globally via npm:

```bash
npm install -g @lethevimlet/sshift
sshift
```

> **Note:** When installing via npm, you'll need to configure autostart yourself (e.g., systemd, launchd, or Task Scheduler).

## 📖 Documentation

Full documentation is available at [GitHub Pages](https://lethevimlet.github.io/sshift/).

- **[Installation](docs/installation.md)** - Detailed installation options
- **[Docker](docs/docker.md)** - Docker deployment and usage
- **[Configuration](docs/configuration.md)** - Configuration files and options
- **[Plugins](docs/configuration.md#plugins)** - AI attention alerts and plugin system
- **[API Reference](docs/api-reference.md)** - Socket.IO events and API
- **[Testing](docs/testing.md)** - Running and writing tests
- **[Contributing](docs/contributing.md)** - How to contribute

## 📦 Installation

### One-Liner Installation (Recommended)

The recommended way to install sshift - automatically handles updates and autostart configuration:

**Linux/macOS:**
```bash
curl -fsSL https://raw.githubusercontent.com/lethevimlet/sshift/main/sshift-install.sh | bash
```

**Windows PowerShell (Admin):**

```powershell
Invoke-Expression (Invoke-WebRequest -Uri "https://raw.githubusercontent.com/lethevimlet/sshift/main/sshift-install.ps1" -UseBasicParsing).Content
```

> **Note:** The Windows installer requires PowerShell to be run as Administrator for npm global installations.

The installer will:
- Install Node.js 20+ if not present
- Install sshift globally via npm
- Start sshift after installation
- Configure autostart (optional, systemd on Linux, launchd on macOS, Task Scheduler on Windows)
- Create config at `~/.local/share/sshift/.env/config.json` with HTTPS enabled
- Print summary with HTTPS access links

### Docker

```bash
docker run -d -p 8022:8022 --name sshift ghcr.io/lethevimlet/sshift:latest

# Or with docker-compose
curl -O https://raw.githubusercontent.com/lethevimlet/sshift/main/docker/docker-compose.yml
docker-compose up -d
```

See [Docker README](docker/README.md) for detailed instructions.

### npm

```bash
npm install -g @lethevimlet/sshift
sshift
```

### From Source (GitHub)

```bash
git clone https://github.com/lethevimlet/sshift.git
cd sshift
npm install
npm start
```

## 🖥️ CLI Reference

```
sshift                      Start server on default port (8022)
sshift --dev                Start in development mode (port 3000, separate PID)
sshift --port 8080          Start server on custom port
sshift --bind 127.0.0.1     Bind to specific address
sshift --status             Check if sshift is running
sshift --stop               Stop running instance
sshift --restart            Restart running instance
sshift --dev --status       Check if dev instance is running
sshift --dev --stop         Stop dev instance
sshift --dev --restart      Restart dev instance
sshift --help               Show help message
```

| Flag | Shorthand | Description |
|------|-----------|-------------|
| `--port <port>` | `-p` | Server port (default: 8022, dev: 3000) |
| `--bind <addr>` | `-b` | Bind address (default: 0.0.0.0) |
| `--dev` | `-d` | Development mode — uses `devPort` from config (default 3000) and a separate PID file so dev and production instances can run side-by-side |
| `--stop` | `-s` | Stop running instance and close its SSH sessions |
| `--restart` | `-r` | Restart running instance; its SSH sessions stay open |
| `--status` | | Check running status |
| `--help` | `-h` | Show help message |

> **Note:** `--dev` sets `NODE_ENV=development`, which switches the default port from 8022 to 3000 (or `devPort` from `config.json`). It also uses a separate PID file (`.sshift-dev.pid`) so you can run a dev instance alongside production and use `--dev --status`/`--dev --stop`/`--dev --restart` to manage it independently.

## ⚙️ Configuration

SSHIFT uses a priority-based configuration system. Config files are searched in order; the first match wins.

### Config File Search (first match wins)

| Priority | Path | Notes |
|----------|------|-------|
| 1 | `<PACKAGE_DIR>/.env/config.json` | NPM package directory |
| 2 | `<PACKAGE_DIR>/config.json` | NPM package root (fallback) |
| 3 | `~/.local/share/sshift/.env/config.json` | User install location |
| 4 | `~/.local/share/sshift/config.json` | User install (no `.env` subdir) |

### Port Priority

1. `--port` CLI argument (highest priority)
2. `PORT` environment variable
3. `config.json` `devPort` (when `NODE_ENV=development` or `--dev`)
4. `config.json` `port` (production)
5. Default: 8022 (production), 3000 (development)

### Bind Address Priority

1. `--bind` CLI argument
2. `BIND` environment variable
3. `config.json` `bind` setting
4. Default: `0.0.0.0`

### Secrets from a secret manager

Bookmark passwords, private keys, passphrases and the speech/LLM keys can be
`"$NAME"` references instead of values: resolved on the server right before
connecting, never stored in `config.json` and never sent to the browser. Start
sshift with those variables, e.g. through the
[sm secret manager](https://github.com/lethevimlet/secret-manager)
(`sm -c 'exec node …/sshift'` with only the needed secrets), or list your own
variables in `SSHIFT_SECRET_VARS`. Without either, every value is used literally
as before. See
[Configuration → Secrets](docs/configuration.md#secrets-from-a-secret-manager-name-references).

See [Configuration](docs/configuration.md) for details.

## 🔒 HTTPS on Local Network (PWA / "Not Secure" Warnings)

When accessing sshift from a LAN IP (e.g., `https://192.168.1.50:8022`), browsers show "Not Secure" warnings because the self-signed certificate is not trusted. This also blocks PWA installation, which requires a trusted secure context.

### Recommended: Trust the Auto-Generated Local CA

On first run sshift creates its own small certificate authority (CA) and signs its HTTPS certificate with it. Both live in `~/.local/share/sshift/` and survive updates. Trust the CA once per device and every certificate sshift issues afterwards (new IPs, renewals) is accepted automatically:

1. **Download the CA certificate** — click **Download CA Certificate** in Settings → Security & Connection Info, visit `https://<your-sshift-host>:8022/api/cert` (works over plain `http://` too), or copy `~/.local/share/sshift/ssl-ca-cert.pem` from the server
2. **Add it to your device's trusted root store:**
   - **Windows:** Double-click the file → Install Certificate → Local Machine → Trusted Root Certification Authorities
   - **macOS:** Double-click the file → Add to Keychain → Set "Always Trust" in Keychain Access
   - **Linux:** Copy to `/usr/local/share/ca-certificates/` and run `sudo update-ca-certificates`
   - **Android (Chrome/Brave):** Settings → Security & privacy → More security settings → Encryption & credentials → Install a certificate → **CA certificate** → pick `sshift-ca.crt` from Downloads
   - **iOS:** Send via AirDrop/email → Open → Install profile → Settings → General → About → Certificate Trust Settings → Enable full trust

After trusting the CA, the "Not Secure" warning will disappear and PWA installation will work.

> Upgrading from a version before 1.8.1: the old certificate was a plain self-signed one that Android refuses to install as a CA. It is replaced by the CA-signed one on first start, so re-download and install the CA once.

### Using Your Own Certificate

You can provide your own TLS certificate via `config.json`:

```json
{
  "enableHttps": true,
  "certPath": "/path/to/your/certificate.pem",
  "keyPath": "/path/to/your/private-key.pem"
}
```

Both `certPath` and `keyPath` must be set together. See [Configuration > HTTPS on Local Network](docs/configuration.md) for full instructions including nginx reverse proxy and mDNS options.

### HTTP → HTTPS Redirect

By default, sshift automatically redirects any plain HTTP requests to HTTPS on the same port — so visiting `http://192.168.1.50:8022` seamlessly upgrades to `https://`. This is controlled by the `httpRedirect` setting (enabled by default). To disable it:

```json
{
  "enableHttps": true,
  "httpRedirect": false
}
```

## 🤖 AI Attention Plugins

SSHIFT includes built-in plugins that detect when AI coding tools are waiting for user input and flash the browser tab to get your attention — perfect for when you're multitasking across tabs.

### OpenCode Attention

Detects when [OpenCode](https://opencode.ai) finishes working (its spinner and "esc interrupt" hint disappear) and flashes the tab.

### Claude Attention

Detects when [Claude Code](https://claude.ai) finishes working or shows a permission dialog ("esc to interrupt" and the spinner disappear) and flashes the tab.

A flash stops as soon as you look at the tab and does not come back until you send the next prompt in that session. Scrolling or moving around with the arrow keys is not a prompt, and a tab you were looking at when the agent finished does not flash after you leave it. Turn each one on or off in **Settings → Sessions** (or **Settings → Plugins**).

### Enabling Plugins

Add plugins to your `config.json`:

```json
{
  "plugins": [
    {
      "name": "opencode-attention",
      "enabled": true,
      "config": {
        "debounceMs": 300,
        "flashDuration": 0,
        "idleThreshold": 3000
      }
    },
    {
      "name": "claude-attention",
      "enabled": true,
      "config": {
        "debounceMs": 300,
        "flashDuration": 0,
        "idleThreshold": 3000,
        "cooldownMs": 1000
      }
    }
  ]
}
```

See [Configuration > Plugins](docs/configuration.md#plugins) for full details.

### Remote Control (local assistants)

The opt-in `remote-control` plugin exposes a **loopback-only, token-protected** HTTP API so a
local assistant (for example a voice assistant's MCP server) can list, switch and rename tabs, open
bookmarks, read a terminal's screen as plain text, type text and press keys. Typing never
presses Enter; submitting is always a separate, explicit key request. It works with no sshift
page open: SSH bookmarks are connected by the server itself, and pages show those tabs when opened.

```json
{ "plugins": [{ "name": "remote-control", "enabled": true, "config": { "port": 8044 } }] }
```

See [Configuration > Remote Control](docs/configuration.md#remote-control-plugin).

## 🛠️ Technology Stack

**Backend:** Node.js, Express, Socket.IO, ssh2  
**Frontend:** xterm.js, xterm addons  
**Development:** ESLint, Puppeteer

## 🤝 Contributing

Contributions are welcome! See [Contributing](docs/contributing.md) for guidelines.

## 📄 License

MIT License - see [LICENSE](LICENSE) for details.

## 🙏 Acknowledgments

- [xterm.js](https://xtermjs.org/) - Terminal emulator for the web
- [ssh2](https://github.com/mscdex/ssh2) - SSH2 client and server modules
- [Socket.IO](https://socket.io/) - Real-time bidirectional event-based communication

## 📞 Support

- **Issues**: [GitHub Issues](https://github.com/lethevimlet/sshift/issues)
- **Discussions**: [GitHub Discussions](https://github.com/lethevimlet/sshift/discussions)

---

**Made with ❤️ by the SSHIFT Team**
