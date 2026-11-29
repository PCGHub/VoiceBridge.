import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { isMainThread } from 'node:worker_threads'

if (!isMainThread) {
  // The upstream ESM worker uses CommonJS globals only in its Node adapter.
  const require = createRequire(import.meta.url)
  const worker = join(dirname(require.resolve('@browsermt/bergamot-translator')), 'worker', 'translator-worker.js')
  globalThis.require = createRequire(worker)
  globalThis.__filename = worker
  globalThis.__dirname = dirname(worker)
}
