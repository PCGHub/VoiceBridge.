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
test('preview clearly identifies unsupported external services', () => {
  assert.match(html, /PREVIEW ONLY/);
  assert.match(html, /external SMS and third-party verification are not active/);
});
test('dialer delegates PUN validation to authenticated API', () => {
  assert.match(app, /callAction\(\{action:"dial",pun:input\.value\}\)/);
  const api=readFileSync(new URL('../api/direct-calls.js',import.meta.url),'utf8');
  assert.match(api,/normalizePun\(input\.pun,/);
  assert.match(api,/if\(!pun\)return send\(400/);
});
