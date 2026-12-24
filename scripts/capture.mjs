#!/usr/bin/env node
/**
 * Usage: node scripts/capture.mjs <url> <out.png> [width] [height] [waitMs]
 * Captures with real viewport emulation (avoids Chrome's minimum window width).
 */
import { launchChrome } from './cdp.mjs';

const [url, out, widthArg = '1200', heightArg = '900', waitArg = '900'] = process.argv.slice(2);
if (!url || !out) {
  console.error('usage: node scripts/capture.mjs <url> <out.png> [width] [height] [waitMs]');
  process.exit(2);
}
const width = Number(widthArg), height = Number(heightArg);
const browser = await launchChrome({ width, height });
try {
  await browser.goto(url, Number(waitArg));
  const metrics = await browser.evaluate('({innerWidth:window.innerWidth,innerHeight:window.innerHeight,scrollWidth:document.documentElement.scrollWidth})');
  console.log(JSON.stringify(metrics));
  await browser.screenshot(out);
  console.log('saved ' + out);
} finally {
  await browser.close();
}
