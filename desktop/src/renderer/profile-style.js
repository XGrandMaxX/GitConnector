'use strict';

// A data-only palette, shared by the main process and renderer. Never accept CSS,
// SVG, URLs or animation names from a profile supplied by another machine.
(function (root) {
  const hex = value => typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value);
  const defaults = () => ({ color: '#6288db', background: '#526ce0', backgroundEnd: '#aa78da',
    frame: 'solid', frameColor: '#8d90ed', frameEnd: '#62c9ba', angle: 135,
    width: 2, radius: 35, pulse: false, image: '' });
  function red(color) {
    if (!hex(color)) return true;
    const rgb = color.slice(1).match(/../g).map(x => parseInt(x, 16) / 255);
    const [r, g, b] = rgb, max = Math.max(...rgb), min = Math.min(...rgb), d = max - min;
    if (d === 0) return false;
    let hue = max === r ? ((g - b) / d + 6) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
    hue *= 60;
    return hue <= 30 || hue >= 330;
  }
  function sanitize(value, owner = false) {
    const out = defaults(), v = value && typeof value === 'object' ? value : {};
    for (const key of ['color', 'background', 'backgroundEnd', 'frameColor', 'frameEnd']) {
      if (hex(v[key])) out[key] = v[key].toLowerCase();
    }
    if (!owner && red(out.color)) out.color = defaults().color;
    if (['none', 'solid', 'double', 'dashed', 'glow'].includes(v.frame)) out.frame = v.frame;
    for (const [key, min, max] of [['angle', 0, 360], ['width', 1, 5], ['radius', 0, 50]]) {
      if (Number.isFinite(v[key])) out[key] = Math.round(Math.max(min, Math.min(max, v[key])));
    }
    out.pulse = owner && v.pulse === true;
    // Images reach this schema only after main-process decoding/re-encoding.
    if (typeof v.image === 'string' && v.image.length <= 350000 &&
        /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(v.image)) out.image = v.image;
    return out;
  }
  function contrast(color, background) {
    const lum = c => c.slice(1).match(/../g).map(x => parseInt(x, 16) / 255)
      .map(x => x <= .04045 ? x / 12.92 : ((x + .055) / 1.055) ** 2.4)
      .reduce((s, x, i) => s + x * [.2126, .7152, .0722][i], 0);
    const ratio = c => (Math.max(lum(c), lum(background)) + .05) / (Math.min(lum(c), lum(background)) + .05);
    if (ratio(color) >= 4.5) return color;
    const end = lum(background) > .4 ? 0 : 255, rgb = color.slice(1).match(/../g).map(x => parseInt(x, 16));
    for (let n = 1; n <= 20; n++) {
      const c = '#' + rgb.map(x => Math.round(x + (end - x) * n / 20).toString(16).padStart(2, '0')).join('');
      if (ratio(c) >= 4.5) return c;
    }
    return end ? '#ffffff' : '#000000';
  }
  const actor = owner => /#([a-f0-9]{8,64})$/i.exec(String(owner || ''))?.[1].toLowerCase() || '';
  const api = { defaults, red, sanitize, contrast, actor };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.ProfileStyle = api;
})(typeof window === 'object' ? window : globalThis);
