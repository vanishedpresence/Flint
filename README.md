<div align="center">
  <img src="public/assets/aistudio/FlintLogo_82e5b51e.png" alt="Flint Logo" width="88" />
  <h1>Flint</h1>
  <p>
    <strong>Desktop &amp; Web customization toolkit for Roblox RIVALS</strong><br />
    Animated Skybox Shaders · Arena Textures · Live SFX Replacer · Server Finder · Bounty Charms Snipe
  </p>
  <p>
    <a href="https://github.com/vanishedpresence/Flint/stargazers">
      <img src="https://img.shields.io/github/stars/vanishedpresence/Flint?style=for-the-badge&color=18181b&labelColor=27272a" alt="GitHub Stars" />
    </a>
    <img src="https://img.shields.io/badge/Platform-Windows%2010%2F11-27272a?style=for-the-badge" alt="Windows 10/11" />
    <img src="https://img.shields.io/badge/Status-In%20Development-b45309?style=for-the-badge" alt="In Development" />
  </p>
</div>

> **In Development:** Flint is actively being developed, and some features, shaders, or live Roblox asset overrides may not work as expected yet.

<div align="center">
  <img src="public/assets/aistudio/RobloxScreenShot20261203_193316725_234d41a5.png" alt="Flint in Roblox RIVALS Showcase" width="100%" />
  <sub>Custom animated nebula skybox and clean arena grid material previewed in Roblox RIVALS.</sub>
</div>

---

## Features

- **3D RIVALS Arena Preview**
  - Interactive first-person Arena 3D viewport with camera FOV control (`70°–120°`) and forward viewing lock so you can inspect skyboxes and surface textures cleanly before applying.
- **Skybox Shaders & Custom Skyboxes**
  - Built-in animated presets (`Aurora`, `Nebula`, `Eclipse`, `Dusk`, `Crimson`, `Daylight`) or choose `NONE` to keep the vanilla skybox.
  - Supports custom 6-face cubemaps, animated frame sequences, horizon tint, brightness, rotation speed, and animation speed.
- **Arena Textures**
  - Built-in presets (`NONE`, `Inverted`, `Roblox Grid`, `Blurry Default`, `Thin Grid`, `Scribble`, `Default Grid`, `Minimal Crosshair`, `Clean Studs`, `Micro Checker`, `Solid Slate`).
  - Automatic Roblox color-shift preview (`#a1a5b5` base / `#787b8f` pattern) with Nearest/Linear filtering and custom PNG, `rbxassetid://`, or direct image link imports.
- **SFX Replacer & Engine Controls**
  - Independent `Hitmarker`, `Critical Hit`, and `Kill Sound` replacement slots with `NONE` support, built-in presets, audio trimming/pitch/gain controls, and import by file, Roblox ID, or direct URL.
  - **Remove First-Person Arms** toggle (`12307734932`, `12307583853`), curated **FFlags** & custom FastFlag editor, and background auto-apply to Roblox on launch.
- **Server Finder & Reserved Server Rejoin**
  - Live Roblox server browser ranked by datacenter proximity and estimated ping, plus instant **Rejoin Reserved Server** detection from Roblox logs.
- **Bounty Charms Snipe (BCS)**
  - Tracks RIVALS Bounty Charm content creators across `In Game (RIVALS)`, `In other game`, `Online`, and `Offline`.
  - Sends native Windows toast notifications with a **Quick Join** button when a tracked creator joins a joinable RIVALS server.
- **Multi-Profile Management**
  - Save, switch, rename, delete, export, and import `.flint.json` profiles.

---

## Building on Windows (Desktop App)

Flint uses **Tauri v2 (Rust)** + **React / Vite / TypeScript** for the native Windows desktop executable (`Flint.exe`).

### Prerequisites
- [Node.js](https://nodejs.org/) (v20+)
- [Rust & Cargo](https://rustup.rs/) (`stable-x86_64-pc-windows-msvc`)
- Microsoft Edge WebView2 Runtime (pre-installed on Windows 10/11)

### Build `.exe`
Run the automated Windows build script from the repository root:

```bat
setup_and_build.bat
```

Or run desktop development mode directly:

```bat
run_desktop_dev.bat
```

---

## Running Web Preview / Tests

```bash
npm install
npm run dev
```

Run the unit test suite and production check:

```bash
npx --yes tsx --test src/utils/rivalsLogic.test.ts
npm run build
npm run lint
```

---

## Support the Project

If Flint helps customize your RIVALS setup, leaving a star on **[vanishedpresence/Flint](https://github.com/vanishedpresence/Flint)** helps support continued development!
