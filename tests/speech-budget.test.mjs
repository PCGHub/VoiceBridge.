import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createSpeechBudget } from '../speech-budget.mjs'

test('speech budget serializes leases and refuses spending beyond its monthly ceiling', t => {
  const budget = createSpeechBudget({ path: ':memory:', serverless: false })
  t.after(() => budget.close())
  assert.equal(budget.run('first', 6), 'ok')
  assert.equal(budget.run('second', 6), 'busy')
  assert.equal(budget.run('second', 0), 'ok')
  assert.equal(budget.run('second', 6), 'busy')
  assert.equal(budget.run('first', 0), 'ok')
  for (let i = 1; i < 1000; i++) {
    assert.equal(budget.run('next', 6), 'ok')
    budget.run('next', 0)
  }
  assert.equal(budget.run('next', 6), 'quota')
})
