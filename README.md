<p align="center">
  <a href="https://opencode.ai">
    <picture>
      <source srcset=".github/assets/logo-ornate-dark.svg" media="(prefers-color-scheme: dark)">
      <source srcset=".github/assets/logo-ornate-light.svg" media="(prefers-color-scheme: light)">
      <img src=".github/assets/logo-ornate-light.svg" alt="OpenCode logo">
    </picture>
  </a>
</p>
<p align="center">The open source AI coding agent.</p>
<p align="center">
  <a href="https://opencode.ai/discord"><img alt="Discord" src="https://img.shields.io/discord/1391832426048651334?style=flat-square&label=discord" /></a>
  <a href="https://www.npmjs.com/package/@opencode/cli"><img alt="npm" src="https://img.shields.io/npm/v/@opencode/cli?style=flat-square" /></a>
  <a href="https://github.com/anomalyco/opencode/actions/workflows/release.yml"><img alt="Build status" src="https://img.shields.io/github/actions/workflow/status/anomalyco/opencode/release.yml?style=flat-square&branch=dev" /></a>
</p>

<p align="center">
  <a href="README.md">English</a> |
  <a href="README.zh.md">简体中文</a> |
  <a href="README.zht.md">繁體中文</a> |
  <a href="README.ko.md">한국어</a> |
  <a href="README.de.md">Deutsch</a> |
  <a href="README.es.md">Español</a> |
  <a href="README.fr.md">Français</a> |
  <a href="README.it.md">Italiano</a> |
  <a href="README.da.md">Dansk</a> |
  <a href="README.ja.md">日本語</a> |
  <a href="README.pl.md">Polski</a> |
  <a href="README.ru.md">Русский</a> |
  <a href="README.bs.md">Bosanski</a> |
  <a href="README.ar.md">العربية</a> |
  <a href="README.no.md">Norsk</a> |
  <a href="README.br.md">Português (Brasil)</a> |
  <a href="README.th.md">ไทย</a> |
  <a href="README.tr.md">Türkçe</a> |
  <a href="README.uk.md">Українська</a> |
  <a href="README.bn.md">বাংলা</a> |
  <a href="README.gr.md">Ελληνικά</a> |
  <a href="README.vi.md">Tiếng Việt</a>
</p>

## ThankGodForOpenCode: TokenProxy by default

This fork of OpenCode adds a built-in `tokenproxy` provider for [ThankGodForTokenProxy](https://api.aidcec-ai-agent.com) and makes Amazon Ergo 1.0 the default model. The default model ref is `tokenproxy/tokenproxy/ergo`: provider `tokenproxy`, model `tokenproxy/ergo` (TokenProxy's alias for `amazon.ergo-1.0` on Bedrock). The only setup is your TokenProxy key in `TOKENPROXY_API_KEY`.

The provider sends OpenAI chat-completions requests to `https://api.aidcec-ai-agent.com/v1` with `Authorization: Bearer <key>`. It lists these models:

| Model ID            | Name            | Input       | Context   | Output  |
| ------------------- | --------------- | ----------- | --------- | ------- |
| `tokenproxy/ergo`   | Amazon Ergo 1.0 | text        | 1,000,000 | 131,072 |
| `tokenproxy/pro`    | Pro             | text, image | 300,000   | 10,000  |
| `tokenproxy/fast`   | Fast            | text        | 128,000   | 10,000  |
| `tokenproxy/vision` | Vision          | text, image | 300,000   | 10,000  |
| `tokenproxy/local`  | Local Qwen      | text        | 32,768    | 8,192   |

### Install and sign in with your email

If your email is on the coding-agent list at [codeacc](https://codeacc.aidcec-ai-agent.com/download), you never handle a key:

```bash
curl -fsSL https://codeacc.aidcec-ai-agent.com/install.sh | bash      # macOS / Linux
```

```powershell
irm https://codeacc.aidcec-ai-agent.com/install.ps1 | iex             # Windows PowerShell
```

The installer reads `https://codeacc.aidcec-ai-agent.com/download/latest.json`, checks the SHA-256 of the build from this repo's GitHub Releases (`tg-v*` tags, built by `.github/workflows/release-thankgod.yml`), and puts `opencode` first on your PATH (`~/.thankgod-opencode/bin`, or `%LOCALAPPDATA%\ThankGodOpenCode\bin` on Windows). Then open a new terminal and run:

```bash
opencode --standalone auth login tokenproxy --method email
opencode --standalone
```

Passing `--standalone` starts ThankGod OpenCode's own private server instead of connecting to an existing upstream OpenCode Desktop background service, so TokenProxy is always available even if upstream OpenCode Desktop is installed on the same machine.

OpenCode shows a code and opens `https://codeacc.aidcec-ai-agent.com/device`. Sign in there with your email (EdUHK SSO or a one-time email code), check the code and press Approve. OpenCode stores your TokenProxy key in its credential store and refreshes it every hour, so a key the admin rotates reaches you on its own. When the admin turns your access off, the next model call fails and OpenCode asks you to sign in again. This works the same over SSH: open the link on any device. `/connect` in the TUI offers the same method, and removing the login signs that device out at codeacc.

Fork builds do not update themselves from upstream OpenCode (`opencode upgrade` and the update check are turned off); run the installer again to update. For local testing, `TOKENPROXY_LOGIN_URL=http://localhost:4600` points the email sign-in at a local [ThankGodForEmailLogin](https://github.com/enoch-sit/ThankGodForEmailLogin) (`npm run dev` there).

### Build from source

Install [Bun](https://bun.sh) 1.4.4 or newer, then from the repo root:

```bash
bun install
bun dev [directory]          # run OpenCode from source
cd packages/core && bun typecheck
bun run test test/plugin/provider-tokenproxy.test.ts
```

### Or set a key yourself

```powershell
$env:TOKENPROXY_API_KEY = "<your TokenProxy key>"   # PowerShell
```

```bash
export TOKENPROXY_API_KEY="<your TokenProxy key>"   # bash/zsh
```

You can also run `/connect`, pick TokenProxy and paste the key there. Without the key the TokenProxy provider stays hidden and OpenCode behaves as upstream does.

### Default model

New sessions use `tokenproxy/tokenproxy/ergo`. A `model` in your own OpenCode config overrides it, for example `"model": "tokenproxy/tokenproxy/pro"`.

Ergo needs the TokenProxy release that adds the `tokenproxy/ergo` alias. That change is not on TokenProxy's main branch yet. Until it ships, pick another model (`/models`). A key restricted to some models may get the request rewritten to a model it is allowed to use.

### The shipped `opencode.json`

The `opencode.json` at the repo root points the `tokenproxy` provider at TokenProxy and reads the key from `TOKENPROXY_API_KEY`. It contains no key. Upstream's `.gitignore` ignores `/opencode.json`, so this file is force-tracked. Never put a key in it.

### Rebasing onto upstream

`upstream` is [anomalyco/opencode](https://github.com/anomalyco/opencode). The fork's changes are `packages/core/src/plugin/provider/tokenproxy.ts`, one line in `packages/core/src/plugin/provider.ts`, its test, `opencode.json` and this section.

```bash
git fetch upstream && git rebase upstream/dev
```

[![OpenCode Terminal UI](services/site/public/v1/docs/assets/lander/screenshot.png)](https://opencode.ai)

---

### Installation

```bash
# YOLO
curl -fsSL https://opencode.ai/v2/install | bash

# Package managers
npm i -g @opencode/cli@latest      # or bun/pnpm/yarn
brew install anomalyco/tap/opencode-v2 # macOS and Linux (recommended, always up to date)
brew install opencode              # macOS and Linux (official brew formula, updated less)
sudo pacman -S opencode            # Arch Linux (Stable)
paru -S opencode-beta              # Arch Linux (Latest from AUR)
mise use -g opencode               # Any OS
nix run github:anomalyco/opencode  # Nix
```

> [!TIP]
> Remove versions older than 0.1.x before installing.

### Desktop App (BETA)

OpenCode is also available as a desktop application. Download it from [opencode.ai/download](https://opencode.ai/download).

| Platform              | Download                           |
| --------------------- | ---------------------------------- |
| macOS (Apple Silicon) | `opencode-desktop-mac-arm64.dmg`   |
| macOS (Intel)         | `opencode-desktop-mac-x64.dmg`     |
| Windows               | `opencode-desktop-win-x64.exe`     |
| Linux                 | `.deb`, `.rpm`, or `.AppImage`     |

```bash
# macOS (Homebrew)
brew install --cask opencode-desktop
```

To build OpenCode (Rune) from source or try `dev` desktop builds, see [`packages/desktop`](./packages/desktop).

#### Installation Directory

The install script installs OpenCode to `$HOME/.opencode/bin`.

### Agents

OpenCode includes two built-in agents you can switch between with the `Tab` key.

- **build** - Default, full-access agent for development work
- **plan** - Read-only agent for analysis and code exploration
  - Denies file edits by default
  - Asks permission before running bash commands
  - Ideal for exploring unfamiliar codebases or planning changes

Also included is a **general** subagent for complex searches and multistep tasks.
This is used internally and can be invoked using `@general` in messages.

Learn more about [agents](https://opencode.ai/docs/agents).

### Documentation

For more info on how to configure OpenCode, [**head over to our docs**](https://opencode.ai/docs).

### Contributing

If you're interested in contributing to OpenCode, please read our [contributing docs](./CONTRIBUTING.md) before submitting a pull request.

### Building on OpenCode

If you are working on a project that's related to OpenCode and is using "opencode" as part of its name, for example "opencode-dashboard" or "opencode-mobile", please add a note to your README to clarify that it is not built by the OpenCode team and is not affiliated with us in any way.

---

**Join our community** [Discord](https://discord.gg/opencode) | [X.com](https://x.com/opencode)
