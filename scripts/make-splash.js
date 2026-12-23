#!/usr/bin/env node
// Render iOS launch images (apple-touch-startup-image) with headless Chromium.
//
//   node scripts/make-splash.js
//
// iOS ignores the manifest's background_color, so an installed web app with no
// startup image launches to a white flash. Each image here is the app icon
// centred on the shell background, at one iPhone's portrait pixel size; the
// <link> tags in public/index.html select them by device-width/height/DPR.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHROME, freePort, launch } from '../test/helpers/cdp.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const ICONS = path.join(ROOT, 'public/icons');
const OUT = path.join(ICONS, 'splash');
const BG = '#111215';

// CSS width × height (portrait) and device pixel ratio. Keep in sync with
// SPLASH_DEVICES in test/splash.test.js and the links in public/index.html.
export const DEVICES = [
  { w: 440, h: 956, dpr: 3 }, // 16 Pro Max
  { w: 402, h: 874, dpr: 3 }, // 16 Pro
  { w: 430, h: 932, dpr: 3 }, // 14/15 Pro Max, 15/16 Plus
  { w: 393, h: 852, dpr: 3 }, // 14/15 Pro, 15/16
  { w: 428, h: 926, dpr: 3 }, // 12/13 Pro Max, 14 Plus
  { w: 390, h: 844, dpr: 3 }, // 12/13/14, 12/13 Pro
  { w: 375, h: 812, dpr: 3 }, // X/XS/11 Pro, 12/13 mini
  { w: 414, h: 896, dpr: 3 }, // XS Max, 11 Pro Max
  { w: 414, h: 896, dpr: 2 }, // XR, 11
  { w: 375, h: 667, dpr: 2 }, // SE 2/3, 6/7/8
];

export const fileFor = ({ w, h, dpr }) => `splash-${w * dpr}x${h * dpr}.png`;

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (!CHROME) {
    console.error('No Chromium/Chrome found (set CHROME_BIN).');
    process.exit(1);
  }
  const svg = fs.readFileSync(path.join(ICONS, 'icon.svg'), 'utf8');
  const dataUrl = `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await launch(await freePort());
  try {
    const seen = new Set();
    for (const d of DEVICES) {
      const name = fileFor(d);
      if (seen.has(name)) continue;
      seen.add(name);
      const W = d.w * d.dpr;
      const H = d.h * d.dpr;
      // The mark is 96 CSS px wide on every device: the size a native launch
      // screen uses, so it reads as the same app on any phone.
      const mark = 96 * d.dpr;
      const png = await browser.eval(`(async () => {
        const img = new Image();
        img.src = ${JSON.stringify(dataUrl)};
        await img.decode();
        const c = document.createElement('canvas');
        c.width = ${W}; c.height = ${H};
        const ctx = c.getContext('2d');
        ctx.fillStyle = ${JSON.stringify(BG)};
        ctx.fillRect(0, 0, ${W}, ${H});
        ctx.drawImage(img, ${Math.round((W - mark) / 2)}, ${Math.round((H - mark) / 2)}, ${mark}, ${mark});
        return c.toDataURL('image/png').split(',')[1];
      })()`);
      fs.writeFileSync(path.join(OUT, name), Buffer.from(png, 'base64'));
      console.log(`✓ splash/${name}: ${W}×${H}`);
    }
  } finally {
    browser.close();
  }
}
