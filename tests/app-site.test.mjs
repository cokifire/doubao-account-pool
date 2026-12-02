import assert from 'node:assert/strict'
import test from 'node:test'

import {
  appSiteHostRegExpSource,
  appTypeFromPartition,
  appTypeFromUrl,
  buildAccountPartition,
  chatUrlForAppType,
  hasLoginSessionCookies,
  normalizeAppType
} from '../dist-electron/app-site.js'

test('recognizes gemini app type and builds its partition', () => {
  assert.equal(normalizeAppType('gemini'), 'gemini')
  assert.equal(buildAccountPartition('gemini', 3), 'persist:gemini_account_003')
  assert.equal(appTypeFromPartition('persist:gemini_account_003'), 'gemini')
  assert.equal(appTypeFromUrl('https://gemini.google.com/app'), 'gemini')
})

test('keeps legacy app types working', () => {
  assert.equal(normalizeAppType('doubao'), 'doubao')
  assert.equal(normalizeAppType('dola'), 'dola')
  assert.equal(normalizeAppType('unknown'), 'doubao')
  assert.equal(buildAccountPartition('doubao', 1), 'persist:doubao_account_001')
})

test('resolves gemini entry url and falls back to default', () => {
  const settings = { geminiChatUrl: 'https://gemini.google.com/custom' }
  assert.equal(chatUrlForAppType(settings, 'gemini'), 'https://gemini.google.com/custom')
  assert.equal(chatUrlForAppType({}, 'gemini'), 'https://gemini.google.com/app')
})

test('gemini login needs SID plus a secure PSID cookie', () => {
  assert.equal(hasLoginSessionCookies('gemini', ['SID', '__Secure-1PSID']), true)
  assert.equal(hasLoginSessionCookies('gemini', ['SID', '__Secure-3PSID']), true)
  assert.equal(hasLoginSessionCookies('gemini', ['SID']), false)
  assert.equal(hasLoginSessionCookies('gemini', ['NID', 'SIDCC']), false)
})

test('doubao/dola login still uses passport cookies', () => {
  assert.equal(hasLoginSessionCookies('doubao', ['sessionid']), true)
  assert.equal(hasLoginSessionCookies('dola', ['sid_tt']), true)
  assert.equal(hasLoginSessionCookies('dola', ['SID']), false)
})

test('share host regex defaults to doubao/dola and excludes gemini', () => {
  const source = appSiteHostRegExpSource()
  assert.match(source, /doubao/)
  assert.match(source, /dola/)
  assert.doesNotMatch(source, /gemini/)
})
