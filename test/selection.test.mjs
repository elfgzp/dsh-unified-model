import { test } from 'node:test'
import assert from 'node:assert/strict'

import { alreadyMatches, isSubagentOwned, selectionOf } from '../index.js'

/**
 * The projection block the Host serves for a listed session.
 *
 * These shapes are copied from a live `sessionController.list()` payload, not
 * invented: the model-selection projection's wire view is `{ lastUsed, next }`
 * and both entries validate against a schema that carries `reasoningEffort`.
 */
function summary(modelSelection, extra = {}) {
  return {
    sessionId: 'session-1',
    updatedAt: 1,
    running: false,
    blank: false,
    projections: modelSelection === undefined ? undefined : { values: { modelSelection } },
    ...extra,
  }
}

test('selectionOf reads the pending selection first', () => {
  const item = summary({
    lastUsed: { provider: 'p', model: 'old', reasoningEffort: 'low' },
    next: { provider: 'p', model: 'new', reasoningEffort: 'max' },
  })
  assert.deepEqual(selectionOf(item), { provider: 'p', model: 'new', reasoningEffort: 'max' })
})

test('selectionOf falls back to lastUsed when nothing is pending', () => {
  const item = summary({
    lastUsed: { provider: 'p', model: 'used', reasoningEffort: 'high' },
    next: null,
  })
  assert.deepEqual(selectionOf(item), { provider: 'p', model: 'used', reasoningEffort: 'high' })
})

test('selectionOf omits an absent effort instead of reporting an empty string', () => {
  const item = summary({ lastUsed: { provider: 'p', model: 'm' }, next: null })
  const value = selectionOf(item)
  assert.equal(value.provider, 'p')
  assert.equal(value.model, 'm')
  assert.equal('reasoningEffort' in value, false)
})

test('selectionOf reports unknown for a session with no recorded selection', () => {
  assert.equal(selectionOf(summary(undefined)), undefined)
  assert.equal(selectionOf(summary(null)), undefined)
  assert.equal(selectionOf({ sessionId: 'x' }), undefined)
})

test('a target that pins effort does not match a session whose effort is unknown', () => {
  // The whole point of the plugin: an unrecorded effort must be rewritten once,
  // so effort actually lands, instead of being assumed already correct.
  const current = { provider: 'p', model: 'm' }
  assert.equal(alreadyMatches(current, { provider: 'p', model: 'm', reasoningEffort: 'max' }), false)
})

test('a session that already carries the full selection is skipped', () => {
  const target = { provider: 'p', model: 'm', reasoningEffort: 'max' }
  assert.equal(alreadyMatches({ ...target }, target), true)
})

test('a matching provider and model with a different effort still needs a write', () => {
  const target = { provider: 'p', model: 'm', reasoningEffort: 'max' }
  assert.equal(alreadyMatches({ provider: 'p', model: 'm', reasoningEffort: 'high' }, target), false)
})

test('a different model needs a write even when the effort matches', () => {
  const target = { provider: 'p', model: 'm', reasoningEffort: 'max' }
  assert.equal(alreadyMatches({ provider: 'p', model: 'other', reasoningEffort: 'max' }, target), false)
})

test('an unknown current selection always needs a write', () => {
  assert.equal(alreadyMatches(undefined, { provider: 'p', model: 'm' }), false)
})

test('a target with no effort matches a session with no effort', () => {
  assert.equal(alreadyMatches({ provider: 'p', model: 'm' }, { provider: 'p', model: 'm' }), true)
})

test('subagent sessions are recognised by origin and by parentage', () => {
  assert.equal(isSubagentOwned({ origin: 'subagent' }), true)
  assert.equal(isSubagentOwned({ parentSessionId: 'session-parent' }), true)
  assert.equal(isSubagentOwned({ sessionId: 'session-top' }), false)
})
