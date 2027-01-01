'use strict';

async function quietChime() {
  if (!window.AudioContext) return;
  let audio;
  try {
    audio = new AudioContext();
    const tone = audio.createOscillator(), gain = audio.createGain();
    tone.connect(gain).connect(audio.destination);
    const start = audio.currentTime;
    tone.frequency.value = 740;
    gain.gain.setValueAtTime(0,start);
    gain.gain.linearRampToValueAtTime(.024,start+.012);
    gain.gain.exponentialRampToValueAtTime(.0001,start+.23);
    // A suspended context may never emit "ended" before the first user gesture.
    const timeout = setTimeout(()=>audio.close().catch(()=>{}),2000);
    tone.onended = () => { clearTimeout(timeout); audio.close().catch(()=>{}); };
    tone.start(start);
    tone.stop(start+.24);
    if (audio.state==='suspended') await audio.resume();
  } catch { audio?.close().catch(()=>{}); }
}

if (document.currentScript?.hasAttribute('data-play')) quietChime();
