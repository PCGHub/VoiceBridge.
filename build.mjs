import { copyFile, cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

const require = createRequire(import.meta.url)
const sdkPath = require.resolve('livekit-client')
const output = new URL('./.vercel-output/', import.meta.url)
const moduleRoot = new URL('./node_modules/', import.meta.url)

await rm(output, { recursive: true, force: true })
await mkdir(output, { recursive: true })
await cp(new URL('./public/', import.meta.url), output, { recursive: true })
await copyFile(sdkPath, new URL('livekit-client.umd.min.js', output))
await copyFile(require.resolve('@supabase/supabase-js/dist/umd/supabase.js'), new URL('v3/supabase.js', output))

const identitySdkNotices = {
  '@supabase/supabase-js': ['LICENSE'],
  '@supabase/auth-js': ['LICENSE'],
  '@supabase/functions-js': ['LICENSE'],
  '@supabase/postgrest-js': ['LICENSE'],
  '@supabase/realtime-js': ['LICENSE'],
  '@supabase/storage-js': ['LICENSE'],
  '@supabase/phoenix': ['LICENSE.md'],
  'iceberg-js': ['LICENSE'],
  'tslib': ['LICENSE.txt', 'CopyrightNotice.txt'],
}
const identitySdkLicense = await Promise.all(
  Object.entries(identitySdkNotices).map(async ([name, files]) => {
    const notices = await Promise.all(
      files.map(file => readFile(new URL(`${name}/${file}`, moduleRoot), 'utf8')),
    )
    return [name, ...notices].join('\n')
  }),
)
await writeFile(new URL('v3/supabase-LICENSE.txt', output), identitySdkLicense.join('\n\n'))

// The LiveKit UMD bundle incorporates these dependencies according to its source map.
const bundledLicenses = {
  '@livekit/mutex': 'LICENSE',
  '@livekit/protocol': 'LICENSE',
  events: 'LICENSE',
  jose: 'LICENSE.md',
  loglevel: 'LICENSE-MIT',
  machina: 'LICENSE',
  sdp: 'LICENSE',
  'sdp-transform': 'LICENSE',
  'webrtc-adapter': 'LICENSE.md',
}
const apacheLicense = await readFile(join(dirname(sdkPath), '..', 'LICENSE'), 'utf8')
const protoVarint = await readFile(new URL('@bufbuild/protobuf/dist/esm/google/varint.js', moduleRoot), 'utf8')
const protoBsdLicense = protoVarint.split('/* eslint-disable')[0].replace(/^\/\/ ?/gm, '').trim()
const licenseSections = await Promise.all(
  Object.entries(bundledLicenses).map(async ([name, file]) =>
    `${name}\n${await readFile(new URL(`${name}/${file}`, moduleRoot), 'utf8')}`),
)
await writeFile(new URL('livekit-client-LICENSE.txt', output), [
  `livekit-client (Apache-2.0)\n${apacheLicense}`,
  `@bufbuild/protobuf (Apache-2.0 and BSD-3-Clause)\nCopyright 2021-2024 Buf Technologies, Inc.\nApache-2.0 text above.\n\n${protoBsdLicense}`,
  ...licenseSections,
].join('\n\n'))
