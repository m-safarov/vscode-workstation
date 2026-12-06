'use strict';
// Colour math shared by the theme generator, the extension and the studio page
// (brightness and contrast and their live preview). OKLCH keeps the hue while
// lightness or colourfulness moves.
const channel = (hex, i) => parseInt(hex.slice(1 + 2 * i, 3 + 2 * i), 16) / 255;
const linear = x => x <= .04045 ? x / 12.92 : ((x + .055) / 1.055) ** 2.4;
const gamma = x => x <= .0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - .055;
const valid = hex => typeof hex === 'string' && /^#[0-9a-f]{6}([0-9a-f]{2})?$/i.test(hex);

const HEX_BYTE = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));
const toHexByte = v => HEX_BYTE[Math.round(gamma(v <= 0 ? 0 : v >= 1 ? 1 : v) * 255)];

function luminance(hex) {
  const r = linear(parseInt(hex.slice(1, 3), 16) / 255);
  const g = linear(parseInt(hex.slice(3, 5), 16) / 255);
  const b = linear(parseInt(hex.slice(5, 7), 16) / 255);
  return r * .2126 + g * .7152 + b * .0722;
}
function contrast(a, b) {
  const la = luminance(a), lb = luminance(b);
  return la >= lb ? (la + .05) / (lb + .05) : (lb + .05) / (la + .05);
}
function blend(a, b, t) {
  const inv = 1 - t;
  const r = Math.round((channel(a, 0) * inv + channel(b, 0) * t) * 255);
  const g = Math.round((channel(a, 1) * inv + channel(b, 1) * t) * 255);
  const bl = Math.round((channel(a, 2) * inv + channel(b, 2) * t) * 255);
  return '#' + HEX_BYTE[r] + HEX_BYTE[g] + HEX_BYTE[bl];
}
function toOklch(hex) {
  const r = linear(parseInt(hex.slice(1, 3), 16) / 255);
  const g = linear(parseInt(hex.slice(3, 5), 16) / 255);
  const b = linear(parseInt(hex.slice(5, 7), 16) / 255);
  const l = Math.cbrt(.4122214708 * r + .5363325363 * g + .0514459929 * b);
  const m = Math.cbrt(.2119034982 * r + .6806995451 * g + .1073969566 * b);
  const s = Math.cbrt(.0883024619 * r + .2817188376 * g + .6299787005 * b);
  const L = .2104542553 * l + .793617785 * m - .0040720468 * s;
  const A = 1.9779984951 * l - 2.428592205 * m + .4505937099 * s;
  const B = .0259040371 * l + .7827717662 * m - .808675766 * s;
  return [L, Math.hypot(A, B), (Math.atan2(B, A) * 180 / Math.PI + 360) % 360];
}
// The closest displayable colour: chroma is reduced until it fits sRGB.
function fromOklch(L, C, H) {
  L = L < 0 ? 0 : L > 1 ? 1 : L;
  const c0 = C > 0 ? C : 0;
  const rad = H * Math.PI / 180;
  const cosH = Math.cos(rad), sinH = Math.sin(rad);
  const evalRgb = c => {
    const a = c * cosH, b = c * sinH;
    const l = (L + .3963377774 * a + .2158037573 * b) ** 3;
    const m = (L - .1055613458 * a - .0638541728 * b) ** 3;
    const s = (L - .0894841775 * a - 1.291485548 * b) ** 3;
    const r = 4.0767416621 * l - 3.3077115913 * m + .2309699292 * s;
    const g = -1.2684380046 * l + 2.6097574011 * m - .3413193965 * s;
    const bl = -.0041960863 * l - .7034186147 * m + 1.707614701 * s;
    return [r, g, bl];
  };
  const fits = rgb => rgb[0] >= -1e-4 && rgb[0] <= 1.0001 && rgb[1] >= -1e-4 && rgb[1] <= 1.0001 && rgb[2] >= -1e-4 && rgb[2] <= 1.0001;
  let rgb = evalRgb(c0);
  if (c0 === 0 || fits(rgb)) {
    return '#' + toHexByte(rgb[0]) + toHexByte(rgb[1]) + toHexByte(rgb[2]);
  }
  // Binary search over the 0.002 chroma step grid so the result stays identical
  // to linear stepping while finishing in <= 8 iterations instead of 200+.
  let lo = 1, hi = Math.ceil(c0 / .002);
  let bestRgb = evalRgb(0);
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const c = Math.max(0, c0 - mid * .002);
    const candidate = evalRgb(c);
    if (c === 0 || fits(candidate)) {
      bestRgb = candidate;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  return '#' + toHexByte(bestRgb[0]) + toHexByte(bestRgb[1]) + toHexByte(bestRgb[2]);
}
// The same hue, moved away from the backgrounds until it reads at `minimum`.
function readable(color, backgrounds, minimum = 4.6) {
  const list = [].concat(backgrounds), ok = c => list.every(bg => contrast(c, bg) >= minimum);
  if (ok(color)) return color;
  const [L, C, H] = toOklch(color), step = luminance(list[0]) < .18 ? .01 : -.01;
  for (let next = L + step; next >= 0 && next <= 1; next += step) {
    const candidate = fromOklch(next, C, H);
    if (ok(candidate)) return candidate;
  }
  return step > 0 ? '#ffffff' : '#000000';
}

const JSX_TAG_SCOPES = ['entity.name.tag.tsx', 'entity.name.tag.js.jsx',
  'support.class.component.tsx', 'support.class.component.js.jsx',
  'entity.name.tag.namespace.tsx', 'entity.name.tag.namespace.js.jsx'];

function usesDiagnosticHue(color) {
  if (!valid(color)) return false;
  const [, chroma, hue] = toOklch(color);
  return chroma >= .035 && (hue < 98 || hue > 340);
}

function regularInk(color, background, minimum = 4.6, string = false) {
  if (!valid(color) || !valid(background)) return color;
  if (!usesDiagnosticHue(color)) return readable(color, background, minimum);
  const [lightness, chroma, hue] = toOklch(color);
  const red = hue < 34 || hue > 340;
  const coolHue = string ? 145 : red ? 310 + ((hue + 20) % 45) / 2 : 195 + (hue - 34) * 1.2;
  const readableLightness = Math.min(.9, Math.max(.24, lightness));
  return readable(fromOklch(readableLightness, Math.min(.16, Math.max(.05, chroma)), coolHue), background, minimum);
}

function syntaxInk(color, background, accent = '#528eac', minimum = 4.6, string = false) {
  const ink = regularInk(color, background, minimum, string);
  if (!valid(ink) || !valid(background)) return ink;
  const [lightness, chroma, hue] = toOklch(ink);
  if (lightness <= .91 && chroma >= .055) return ink;
  const reference = regularInk(valid(accent) ? accent : '#528eac', background);
  const [, referenceChroma, referenceHue] = toOklch(reference);
  const toneHue = chroma >= .034 ? hue : referenceChroma >= .04 ? referenceHue : 230;
  const toned = fromOklch(Math.min(.87, Math.max(.31, lightness)), Math.max(.07, chroma), toneHue);
  return regularInk(toned, background, minimum, string);
}

function jsxInk(background, ...references) {
  // Follow each theme's hue, using another accent when red would look like a diagnostic.
  const tone = references.filter(valid).find(color => toOklch(color)[1] >= .045 && !usesDiagnosticHue(color)) || '#528eac';
  const [lightness, chroma, hue] = toOklch(tone);
  return syntaxInk(fromOklch(lightness, Math.min(chroma, .115), hue), background, tone, 5.2);
}
// Comments keep their hue where possible, with visible colour and contrast.
// Lightness moves first; a nearby hue avoids other code roles when necessary.
// A grey or nearly grey comment (chroma below 0.05) takes the classic comment
// green instead of its washed-out hue: comments are never grey.
function commentColor(color, background, accept = () => true) {
  const [L, C, H] = toOklch(color), hue = C < .05 ? 150 : H;
  for (const offset of [0, 15, -15, 30, -30, 45, -45, 60, -60]) {
    for (let step = 0; step <= 100; step++) for (const lightness of [L + step * .01, L - step * .01]) {
      if (lightness < 0 || lightness > 1) continue;
      const candidate = fromOklch(lightness, Math.min(.16, Math.max(.09, C)), hue + offset);
      if (contrast(candidate, background) >= 5 && toOklch(candidate)[1] >= .08 && accept(candidate)) return candidate;
    }
  }
  return readable(color, background, 5);
}
// The comment colour of an Aster palette: a clear green from the comment-green
// family (green, sea green, olive green, teal), calmer than the code around it.
// `accept` keeps it apart from the palette's other roles; a theme with green
// strings gets the nearest member of the family that still reads differently.
const COMMENT_HUES = [145, 160, 175, 130, 190, 205, 115, 100];
function greenComment(background, accept = () => true, chroma = .12) {
  const dark = luminance(background) < .18, start = dark ? .74 : .5;
  for (const hue of COMMENT_HUES) {
    for (let step = 0; step <= 40; step++) for (const lightness of [start + step * .01 * (dark ? 1 : -1), start - step * .01 * (dark ? 1 : -1)]) {
      if (lightness < 0 || lightness > 1) continue;
      const candidate = fromOklch(lightness, chroma, hue);
      if (contrast(candidate, background) >= 5 && toOklch(candidate)[1] >= Math.min(chroma - .01, .085) && accept(candidate)) return candidate;
    }
  }
  return commentColor('#6a9955', background, accept);
}
// Studio controls: brightness changes colourfulness, contrast the lightness
// distance from the editor background. Text never drops below 4.5:1.
function tune(color, background, brightness = 0, contrastShift = 0) {
  if (!valid(color) || !valid(background) || (!brightness && !contrastShift)) return color;
  const alpha = color.slice(7), [L, C, H] = toOklch(color.slice(0, 7)), [Lb] = toOklch(background.slice(0, 7));
  const next = fromOklch(Lb + (L - Lb) * (1 + contrastShift / 100), C * (1 + brightness / 100), H);
  return readable(next, background.slice(0, 7), Math.min(4.5, contrast(color.slice(0, 7), background.slice(0, 7)))) + alpha;
}
// The colour a code role of an Aster palette takes in the editor and in the
// studio's previews: retuned, and a comment kept a clear colour at 5:1.
function codeInk(color, background, brightness, contrastShift, comment) {
  const ink = tune(color, background, brightness, contrastShift);
  if (comment) return commentColor(ink, background);
  return usesDiagnosticHue(color) ? ink : syntaxInk(ink, background, color);
}
const asterColor = { luminance, contrast, blend, toOklch, fromOklch, readable, regularInk, syntaxInk, usesDiagnosticHue, jsxInk, JSX_TAG_SCOPES, commentColor, greenComment, COMMENT_HUES, tune, codeInk, valid };
// The studio page loads this file as a plain script, where there is no `module`.
if (typeof module === 'object') module.exports = asterColor; else globalThis.AsterColor = asterColor;
