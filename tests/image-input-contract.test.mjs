import assert from 'node:assert/strict'
import test from 'node:test'

import { normalizeImageAspectRatioInput } from '../dist-electron/image-input-contract.js'

function expectRatio(input, expected) {
  const result = normalizeImageAspectRatioInput(input)
  assert.equal(result.ok, true)
  assert.equal(result.aspectRatio, expected)
}

function expectError(input, pattern) {
  const result = normalizeImageAspectRatioInput(input)
  assert.equal(result.ok, false)
  assert.match(result.error, pattern)
}

test('returns null when size and aspect_ratio are omitted', () => {
  expectRatio({}, null)
  expectRatio({ size: undefined, aspect_ratio: undefined }, null)
  expectRatio({ size: '', aspect_ratio: '  ' }, null)
  expectRatio({ size: null, aspect_ratio: null }, null)
})

test('maps exact Gemini aspect ratios from pixel sizes', () => {
  expectRatio({ size: '1024x1024' }, '1:1')
  expectRatio({ size: '768x1024' }, '3:4')
  expectRatio({ size: '1024x768' }, '4:3')
  expectRatio({ size: '576x1024' }, '9:16')
  expectRatio({ size: '1024x576' }, '16:9')
})

test('preserves OpenAI standard landscape and portrait size mappings', () => {
  expectRatio({ size: '1536x1024' }, '16:9')
  expectRatio({ size: '1024x1536' }, '9:16')
})

test('maps other non-Gemini sizes to the nearest ratio in log space', () => {
  expectRatio({ size: '800x600' }, '4:3')
  expectRatio({ size: '600x800' }, '3:4')
  expectRatio({ size: '1920x1080' }, '16:9')
  expectRatio({ size: '1080x1920' }, '9:16')
})

test('accepts auto and case-insensitive WxH', () => {
  expectRatio({ size: 'auto' }, null)
  expectRatio({ size: ' AUTO ' }, null)
  expectRatio({ size: ' 576X1024 ' }, '9:16')
})

test('accepts each explicit aspect_ratio without size', () => {
  for (const ratio of ['1:1', '3:4', '4:3', '9:16', '16:9']) {
    expectRatio({ aspect_ratio: ratio }, ratio)
    expectRatio({ aspect_ratio: ` ${ratio} ` }, ratio)
  }
})

test('explicit aspect_ratio overrides auto or an omitted size', () => {
  expectRatio({ size: 'auto', aspect_ratio: '3:4' }, '3:4')
  expectRatio({ aspect_ratio: '4:3' }, '4:3')
})

test('accepts size with a consistent explicit aspect_ratio', () => {
  expectRatio({ size: '1024x1536', aspect_ratio: '9:16' }, '9:16')
  expectRatio({ size: '768x1024', aspect_ratio: '3:4' }, '3:4')
  expectRatio({ size: '1024x768', aspect_ratio: '4:3' }, '4:3')
})

test('rejects conflicting size and aspect_ratio', () => {
  expectError({ size: '1024x1536', aspect_ratio: '16:9' }, /conflicts with size \(size maps to 9:16\)/)
  expectError({ size: '768x1024', aspect_ratio: '9:16' }, /conflicts with size/)
})

test('rejects unsupported explicit aspect ratios', () => {
  expectError({ aspect_ratio: '2:3' }, /aspect_ratio must be one of/)
  expectError({ aspect_ratio: '9-16' }, /aspect_ratio must be one of/)
  expectError({ aspect_ratio: 0.5625 }, /must be strings/)
})

test('rejects malformed sizes', () => {
  for (const size of ['9:16', '1024', '1024x', 'x1024', '0x1024', '1024x0', '-1x1024', '1.5x2', 'automatic']) {
    expectError({ size }, /size must be in WxH format/)
  }
  expectError({ size: 1024 }, /must be strings/)
})

test('rejects dimensions outside safe integer range', () => {
  expectError({ size: '999999999999999999999x1024' }, /size must be in WxH format/)
})
