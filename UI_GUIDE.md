# UI work (read this before changing anything)

You may change the look and layout in `src/components/`, `src/App.tsx` and `src/index.css`.

## Do not edit
- `engine/` (the asset replacement engine)
- `src-tauri/`
- `build.bat` and `.github/`
- `src/utils/deployPayload.ts`, `extras.ts`, `clientProfile.ts`, `desktopBridge.ts`, `profiles.ts`

Do not add your own proxy, cache patching or sound replacement code. The engine does all of that.

## How the UI talks to the app
- Apply: `applyOverridesToRoblox(buildDeployPayload({...}))`. Pass every setting, including
  `font`, `rankIcons` and `removeArms`; anything left out is switched off.
- Call `preloadBuiltinFonts()` before building a payload.
- The result is `{ patched, hint?, error?, closedRoblox? }`. The call throws if the engine
  cannot start; show that message to the user.
- Restore: `restoreRobloxDefaults()`.
- FastFlags: `syncCustomFflags(customFflags, fflags)`.

## Data
- Font: `{ id: 'none' | 'minecraft' | 'montserrat' | 'custom', name?, dataBase64? }`
- Rank icons: keyed by original asset ID; `{ type: 'asset', assetId }` or `{ type: 'image', dataUrl }` (PNG).
- Lists of fonts and ranks: `src/utils/extras.ts`.

After changes, run `npm run lint` and `npm run build`.
