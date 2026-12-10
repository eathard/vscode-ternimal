# Ternimal

<p align="center">
  🌐 <a href="https://vscode-ternimal.github.io">vscode-ternimal.github.io</a>
</p>

<p align="center">
  <b>Multi-tab terminal that shares its sessions with any browser on your LAN — scan a QR code and your phone is attached to the same tabs the desktop shows.</b>
</p>

<p align="center">
  <img src="docs/images/same-session.png" alt="Desktop window and phone browser showing the same terminal session side by side" width="820">
</p>
<p align="center"><i>Same session, two screens: the desktop window and a phone browser are attached to the identical live PTY</i></p>

<p align="center">
  English | <a href="README.zh-CN.md">简体中文</a>
</p>

---

### Overview

Ternimal is a standalone terminal emulator (xterm.js + node-pty, VS Code
terminal patterns) with a remote layer on top: a `SessionRegistry` in the
main process is the single source of truth, and both the local Electron
window and browser clients on the LAN/VPN attach to the **same PTY
sessions** over HTTPS. Sessions survive window close, page refresh and
network drops — a ring-buffer replay rehydrates scrollback on re-attach.

### The pain it removes

You start a long-running job — an AI agent refactoring a repo, a build, a
`docker build`, a training run — in a desktop terminal. Then you walk away.
Your options until now:

- **Stay at the desk** to babysit it.
- **SSH in from the phone** — which opens a *new* session, not the one that's
  already running. You see nothing of your scrollback, your tabs, your agent.
- **Share a tmux/screen session over SSH** — workable, but needs a client
  app, keys, a running sshd, and tmux discipline on every session.

Ternimal's answer: the sessions already live in the terminal you use —
**any browser on the LAN can attach to those exact sessions**, and they
survive every disconnect.

```text
   desktop (Electron)          phone / tablet / laptop (browser)
   ┌─────────────────┐         ┌───────────────┐
   │ tab1 ▸ claude   │◀──same──▶│  tab1 ▸ claude │   scan QR → in
   │ tab2 ▸ htop     │  PTYs   │  tab2 ▸ htop   │   refresh → replay
   └─────────────────┘         └───────────────┘
```

### Highlights

- **Scan-to-sign-in** — a per-launch 192-bit access token rides in the URL
  *fragment* (never sent to the server, never logged). The tray shows a QR
  code; the phone scans it and is in. Token rotates every launch, or on
  demand from the tray (kills all sessions instantly).

  <p align="center"><img src="docs/images/signin.png" alt="Sign-in page with certificate SHA-256 fingerprint" width="560"></p>

- **Zero client install, shared sessions** — remote access is a plain HTTPS
  page; the local window and browsers stay consistent via the same tab list.

  <p align="center"><img src="docs/images/web-desktop.png" alt="The same terminal tabs in a desktop browser" width="760"></p>

- **Mobile soft keyboard** — draggable floating bar: sticky Ctrl/Alt/Shift
  (arbitrary combos, one-shot), Esc/Tab and ↑↓←→ keys that follow the
  terminal's cursor mode (DECCKM). `Ctrl+C`, readline meta-jumps and vim
  navigation work from a phone.

  <p align="center"><img src="docs/images/web-mobile.png" alt="Phone view with the floating soft-keyboard bar, Ctrl held sticky" width="240"></p>

- **Zero-knowledge relay networking** — reach a machine behind NAT/firewall
  from anywhere: self-host the relay (`relay/`, single-file Node, zero deps)
  or buy hosted access. Zero knowledge with end-to-end encryption on by
  default (the server only ever sees ciphertext); the master code is both
  identity and billing unit, subcodes expire/revocable; **one master = one
  live device** (intent-preempt on conflicts, ~30s auto-migration when you
  switch machines — no reconnect wars).

- **One-paste setup token** — for first-time buyers: issuing a master code
  in the admin page also mints a `tconf_v1_…` token (URL + master + CA
  cert, compressed). Paste it into the app's top card → preview → apply;
  no manual certificate files, no paths to fill.

- **Privacy-first networking** — self-signed TLS (SHA-256 fingerprint shown
  on both the sign-in page and the tray — anti-MITM), LAN/VPN only by
  design, per-IP rate limiting, `HttpOnly`+`Secure`+`SameSite=Strict`
  cookies, WS upgrade re-validation.
- **Engineering discipline** — 220+ automated assertions across 6 suites,
  including a real-Chrome end-to-end run.

### Use cases

- **Supervise AI agents from the couch** — Claude Code / Codex CLI running
  on the desktop; check in, send the next prompt or `Ctrl+C` a runaway task
  from your phone.
- **Ops without leaving bed (or the meeting)** — a server in the home lab /
  office LAN: start a migration at your desk, confirm it from any device.
- **Pairing on the LAN** — a colleague opens the link and watches the *same*
  live session you're driving; no screen-sharing software, no cloud.
- **Crash-proof mobile CLI** — subway Wi-Fi drops, the phone sleeps — the
  session keeps running; reconnect replays everything you missed.

### Local terminal features

| | |
|---|---|
| New / close / switch tab | `Ctrl+Shift+T` / `Ctrl+W` / `Ctrl+Tab` |
| Search / theme toggle | `Ctrl+Shift+F` / `Ctrl+Shift+L` |
| Rendering | WebGL with automatic DOM fallback, Unicode 11, truecolor |
| Platforms | Windows (ConPTY) / macOS / Linux (POSIX PTY) |

<p align="center"><img src="docs/images/desktop-window.png" alt="The Ternimal desktop window running the shared session" width="620"></p>

### Quick start

```bash
git clone https://github.com/eathard/vscode-ternimal.git
cd vscode-ternimal
npm install --include=dev   # dev tooling is required for builds
npm run rebuild             # native modules (node-pty) against Electron
npm run dev                 # build + launch
```

On first launch the app prints the access URL and shows the tray icon.
Tray menu → **Access info (QR code)** → scan with a phone → trust the
self-signed certificate (compare fingerprints if paranoid) → you are in.

### Verify everything

```bash
npm run verify                  # unit + protocol + reconnect + soft-keys
node scripts/smoke-e2e.mjs      # real Electron + real bash + TLS roundtrip
npm run verify:browser          # real Chrome end-to-end (needs google-chrome)
```

Suites print `N/M passed` and exit non-zero on failure — see
[docs/verification-standard.md](docs/verification-standard.md).

### Platform support

| Platform | Status |
|----------|--------|
| Linux (deb/AppImage) | ✅ verified end-to-end (development platform) |
| Windows | ⚠️ base terminal works (ConPTY paths); remote layer untested — reports welcome |
| macOS | ⚠️ untested |

`ws` and `node-pty` must stay webpack externals — bundling `ws` deadlocks
the Electron main loop (forensics: `docs/test-reports/` M2 §4).

### Security model — read before exposing this anywhere

Ternimal serves a **shell over the network**. That is the feature and the
risk. Mitigations: HTTPS-only, one dynamic token per launch (constant-time
compare, fragment-carried, instantly rotatable), dual fingerprint display,
per-IP lockout, hardened cookies. Sessions/auth are deliberately in-memory
— restarting revokes everything.

**Do not port-forward it to the internet.** LAN/VPN only; the boundary is
part of the design.

### Multiple instances (option B)

Several mutually isolated Ternimal instances can run in parallel on one
machine — each with its own config, certificate, relay master code and port:

```bash
# second instance (pick any id: letters, digits, - and _, ≤32 chars)
npx electron . --no-sandbox --ternimal-instance=work
# or via environment variable: TERNIMAL_INSTANCE=work
```

- **Separate config** — `<userData>/instances/<id>/config/config.json`
  (cloned from the default config on first run, but with **relay disabled**
  — two instances must each fill in their own master code before enabling
  it, so the same master code cannot take over the other instance on the
  relay side).
- **Matching colours** — the instance id is hashed to a fixed palette; the
  tab bar background / accent line and the **tinted tray icon** share the
  same colour, and the window title carries the instance label, so multiple
  instances are recognisable at a glance.
- **Port coexistence** — if the configured port is taken (usually by another
  instance) it falls back to a random port instead of failing to start.
- **Relay coexistence** — different master codes mean different channels;
  two instances stay online simultaneously without interfering
  (`verify-multi-instance` 5/5).

Verify: `npm run verify:instances`

### Documentation

- [docs/remote-terminal-requirements.md](docs/remote-terminal-requirements.md) — requirements (with iteration history)
- [docs/technical-design.md](docs/technical-design.md) — architecture decisions
- [docs/final-delivery-report.md](docs/final-delivery-report.md) — delivery report + known limitations
- [docs/test-reports/](docs/test-reports/) — per-milestone verification reports
- Screenshots: [docs/images/](docs/images/) (release art) · [docs/test-reports/screenshots/](docs/test-reports/screenshots/) (verification captures)

### How it compares

| | Attach to the session on your screen | Client install | Sessions survive | Mobile combo keys | Cloud dependency |
|---|---|---|---|---|---|
| **Ternimal** | ✅ that's the point | browser only | built-in (replay) | sticky Ctrl/Alt/Shift + arrows | none |
| plain SSH from phone | ✗ new session | SSH client + keys | ✗ dies with the connection | varies | none |
| tmux + SSH app | needs tmux discipline | SSH client + keys | via tmux | varies | none |
| ttyd / wetty / gotty | ✗ new session per connect | browser | ✗ | ✗ | none |
| tunnel + web terminal | ✗ | browser | varies | ✗ | **yes** |

### Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Short version: run the full verify
matrix before sending anything that touches the transport seam, the
registry, or the remote server.

---

## Acknowledgments

This project is inspired by and extracts patterns from the [Visual Studio Code](https://github.com/microsoft/vscode) terminal implementation.

## License

[MIT](LICENSE)
