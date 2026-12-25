# tubeplus

A small YouTube player add-on for Firefox and Chrome. It covers the handful of Enhancer for YouTube features I actually use, with no dependencies and no tracking. It is about 900 lines of plain JS, CSS and HTML.

<a href="https://go8.eu/app/tubeplus"><img src=".github/go8-firefox-chromium.svg" alt="Download from go8 for Firefox and Chromium" height="48"></a>

Also on [Firefox Add-ons](https://addons.mozilla.org/firefox/addon/np1-tubeplus/).

## Features

- **Default speed**: every new video starts at your speed (1.75× out of the box), because YouTube forgets it. The extension owns the rate, so YouTube resetting it after ads, quality switches or source reloads gets undone. Speeds you pick in YouTube's own speed menu, speed slider or `Shift+<` / `Shift+>` are respected. Live streams always play at 1×.
- **Cassette pitch**: faster playback sounds higher and slower sounds lower, like a tape deck. It uses the browser's native `preservesPitch = false`, with no audio processing. It is off by default; turn it on in settings.
- **Speed button** (speedometer icon) in the player bar:
  - scroll wheel: ±0.05× (configurable)
  - click: toggle 1× and your default
  - middle-click: reset to the default
- **Cassette** button (tape icon, blue when on): turns cassette pitch on or off. The choice is saved.
- **Volume boost** button (speaker-plus icon):
  - scroll wheel: ±10%, up to 600%
  - click: toggle boost on or off
  - Web Audio is only hooked up after your first click or keypress on the page, so autoplay never goes silent. A yellow `…` label means the boost is waiting for that click.
- **Screenshot** button: saves the current frame as a PNG at native resolution. Shift-click copies it to the clipboard instead.
- **Cinema mode** button: dims everything around the player. Click the dark area or press Esc to exit. It can optionally switch on automatically while a video plays.

Settings live in the toolbar popup and apply immediately.

## Build

```sh
node build.js              # dist/firefox and dist/chrome
node build.js --package    # also dist/tubeplus-<browser>-<version>.zip
```

No npm install is needed.

## Install (unpacked)

- **Firefox** (140+, needed for the `data_collection_permissions` manifest key): open `about:debugging#/runtime/this-firefox`, choose *Load Temporary Add-on*, then pick `dist/firefox/manifest.json`.
- **Chrome** (116+): open `chrome://extensions`, enable Developer mode, choose *Load unpacked*, then pick `dist/chrome`.

Don't run Enhancer for YouTube at the same time, because both extensions will fight over playback speed and audio routing.

## Layout

```
src/content.js      player logic (speed, pitch, boost, screenshot, cinema, buttons)
src/background.js   saves screenshots via the downloads API
src/popup.*         settings
src/defaults.js     default settings
manifests/          per-browser manifest.json
build.js            copy + zip, no dependencies
```
