// Shared default settings (loaded by content script and popup).
globalThis.TP_DEFAULTS = Object.freeze({
  defaultSpeed: 1.75,    // applied to every new video
  speedStep: 0.05,       // per wheel notch on the speed button
  rememberSpeed: false,  // true: new videos start at the last used speed
  cassettePitch: false,  // true: pitch follows speed (preservesPitch = false)
  defaultBoost: 100,     // volume boost in %, 100 = off
  cinemaOpacity: 0.9,    // darkness of cinema mode panels
  autoCinema: false,     // dim on play, undim on pause/end
});
