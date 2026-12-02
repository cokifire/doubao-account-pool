import assert from 'node:assert/strict'
import test from 'node:test'

import { normalizeImageGenerateInput } from '../dist-electron/image-input-contract.js'

const defaults = { maxReferenceImages: 10 }

test('fills defaults for a minimal image payload', () => {
  const result = normalizeImageGenerateInput({ prompt: '画一只猫' }, defaults)
  assert.equal(result.ok, true)
  assert.deepEqual(result.value, {
    model: 'gemini_image',
    prompt: '画一只猫',
    referenceImagePaths: [],
    callbackUrl: null,
    source: '',
    aspectRatio: null
  })
})

test('accepts a supported aspect ratio and rejects an unsupported one', () => {
  assert.equal(normalizeImageGenerateInput({ prompt: 'x', aspectRatio: '16:9' }, defaults).value.aspectRatio, '16:9')
  assert.equal(normalizeImageGenerateInput({ prompt: 'x', aspectRatio: '9:16' }, defaults).value.aspectRatio, '9:16')

  const bad = normalizeImageGenerateInput({ prompt: 'x', aspectRatio: '21:9' }, defaults)
  assert.equal(bad.ok, false)
  assert.equal(bad.error, 'unsupported aspectRatio')
})

test('rejects an unsupported image model', () => {
  const result = normalizeImageGenerateInput({ prompt: 'x', model: 'gemini_video' }, defaults)
  assert.equal(result.ok, false)
  assert.equal(result.error, 'unsupported model')
})

test('rejects an empty prompt', () => {
  assert.equal(normalizeImageGenerateInput({ prompt: '   ' }, defaults).ok, false)
})

test('parses reference image paths and limits count', () => {
  assert.deepEqual(
    normalizeImageGenerateInput({ prompt: 'x', referenceImagePaths: ['a.png', 'b.png'] }, defaults).value.referenceImagePaths,
    ['a.png', 'b.png']
  )
  const tooMany = normalizeImageGenerateInput(
    { prompt: 'x', referenceImagePaths: Array.from({ length: 11 }, (_, i) => `${i}.png`) },
    defaults
  )
  assert.equal(tooMany.ok, false)
})

test('rejects callback urls with credentials', () => {
  const result = normalizeImageGenerateInput({ prompt: 'x', callbackUrl: 'https://user:pass@example.com/cb' }, defaults)
  assert.equal(result.ok, false)
  assert.match(result.error, /callbackUrl/)
})
