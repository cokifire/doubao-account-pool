import assert from 'node:assert/strict'
import test from 'node:test'

import {
  classifyGeminiFailure,
  pickNewImageUrls,
  shouldRefundGeminiQuota
} from '../dist-electron/gemini-page-state.js'

test('classifies login, quota, content and generation failures', () => {
  assert.equal(classifyGeminiFailure('Sign in to Gemini to continue'), 'login_required')
  assert.equal(classifyGeminiFailure('You have reached your usage limit'), 'quota_exhausted')
  assert.equal(classifyGeminiFailure("I can't create that, it violates policy"), 'content_rejected')
  assert.equal(classifyGeminiFailure('Something went wrong generating'), 'generation_failed')
  assert.equal(classifyGeminiFailure('普通回复内容'), 'unknown')
})

test('refunds only pre-submit and non-charge failures', () => {
  assert.equal(shouldRefundGeminiQuota('login_required'), true)
  assert.equal(shouldRefundGeminiQuota('content_rejected'), true)
  assert.equal(shouldRefundGeminiQuota('quota_exhausted'), false)
  assert.equal(shouldRefundGeminiQuota('generation_failed'), false)
})

test('picks only new http/blob/data image urls', () => {
  const baseline = ['https://storage.googleapis.com/old.png']
  const current = [
    'https://storage.googleapis.com/old.png',
    'https://storage.googleapis.com/new.png',
    'blob:https://gemini.google.com/abc-123',
    'data:image/png;base64,AAAA',
    'not-a-url'
  ]
  assert.deepEqual(pickNewImageUrls(current, baseline), [
    'https://storage.googleapis.com/new.png',
    'blob:https://gemini.google.com/abc-123',
    'data:image/png;base64,AAAA'
  ])
})
