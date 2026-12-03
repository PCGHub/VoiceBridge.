import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../public/v3/index.html', import.meta.url), 'utf8');
const app = readFileSync(new URL('../public/v3/app.js', import.meta.url), 'utf8');
const server = readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');

test('V3 is mounted independently and preserves the original V2 route', () => {
  assert.match(server, /\['\/v3', \['v3\/index\.html'/);
  assert.match(server, /\['\/call', \['index\.html'/);
  assert.match(server, /\['\/', \['index\.html'/);
});
test('translation entry links to existing V2.2 workspace', () => {
  assert.match(html, /href="\/" class="translation"/);
  assert.match(html, /Multilingual \/ Translation/);
});
test('preview does not claim live calling, registration, or SMS', () => {
  assert.match(html, /PREVIEW ONLY/);
  assert.match(html, /This preview cannot place calls/);
  assert.match(html, /calling, messaging, SMS/i);
});
test('internal PUN validation excludes external country codes', () => {
  assert.match(app, /const n=input\.value\.replace/);
  assert.match(app, /country codes and dialing symbols are not yet supported/);
});
