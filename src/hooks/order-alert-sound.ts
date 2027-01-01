let audio: AudioContext | null = null;
let lastPlayed = 0;

/**
 * Browsers allow sound only after the page has been touched once, so the first tap or key
 * anywhere in Seramet prepares it. Returns the function that stops listening.
 */
export function unlockSound() {
  const unlock = () => {
    try {
      audio ??= new AudioContext();
      if (audio.state === "suspended") void audio.resume().catch(() => undefined);
    } catch {
      // No sound on this device: the pop-up still shows.
    }
  };
  // An installed till is usually allowed at once.
  unlock();
  window.addEventListener("pointerdown", unlock);
  window.addEventListener("keydown", unlock);
  return () => {
    window.removeEventListener("pointerdown", unlock);
    window.removeEventListener("keydown", unlock);
  };
}

/** Three rising notes, loud enough for a busy counter. */
export function playOrderAlert() {
  // Moving between pages restarts the alert; it must not sound twice at once.
  if (audio?.state !== "running" || Date.now() - lastPlayed < 3_000) return;
  lastPlayed = Date.now();
  const context = audio;
  [660, 880, 1_175].forEach((pitch, index) => {
    const start = context.currentTime + index * 0.18;
    const tone = context.createOscillator();
    const volume = context.createGain();
    tone.frequency.value = pitch;
    volume.gain.setValueAtTime(0.35, start);
    volume.gain.exponentialRampToValueAtTime(0.001, start + 0.35);
    tone.connect(volume).connect(context.destination);
    tone.start(start);
    tone.stop(start + 0.35);
    tone.onended = () => {
      tone.disconnect();
      volume.disconnect();
    };
  });
}

/** Sound is on unless this person turned it off on this device. */
export function readMuted(key: string) {
  try {
    return localStorage.getItem(key) === "off";
  } catch {
    return false;
  }
}

export function saveMuted(key: string, muted: boolean) {
  try {
    if (muted) localStorage.setItem(key, "off");
    else localStorage.removeItem(key);
  } catch {
    // Storage is unavailable: the choice lasts until the page closes.
  }
}
