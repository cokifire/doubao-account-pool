import assert from 'node:assert/strict'
import test from 'node:test'

import { validateGeminiProxyUrl } from '../dist-electron/gemini-proxy.js'

test('accepts plain http/https/socks5 host:port', () => {
  for (const [url, scheme] of [
    ['http://127.0.0.1:7890', 'http'],
    ['https://proxy.example.com:443', 'https'],
    ['socks5://127.0.0.1:1080', 'socks5']
  ]) {
    const result = validateGeminiProxyUrl(url)
    assert.equal(result.ok, true)
    assert.equal(result.scheme, scheme)
    assert.equal(result.username, undefined)
    assert.equal(result.password, undefined)
  }
})

test('keeps rules as scheme://host:port without credentials', () => {
  const result = validateGeminiProxyUrl('http://user:pass@1.2.3.4:8080')
  assert.equal(result.ok, true)
  assert.equal(result.rules, 'http://1.2.3.4:8080')
  assert.equal(result.username, 'user')
  assert.equal(result.password, 'pass')
})

test('parses credentials containing # ! & as raw username/password', () => {
  const result = validateGeminiProxyUrl('http://nuD#****8Y0X:wTs8****P!1&53#@103.114.160.158:46034')
  assert.equal(result.ok, true)
  assert.equal(result.rules, 'http://103.114.160.158:46034')
  assert.equal(result.username, 'nuD#****8Y0X')
  assert.equal(result.password, 'wTs8****P!1&53#')
  assert.equal(result.scheme, 'http')
})

test('splits userinfo on the last @ so @ in password stays intact', () => {
  const result = validateGeminiProxyUrl('http://user:pa@ss@1.2.3.4:8080')
  assert.equal(result.ok, true)
  assert.equal(result.username, 'user')
  assert.equal(result.password, 'pa@ss')
  assert.equal(result.rules, 'http://1.2.3.4:8080')
})

test('decodes percent-encoded credentials', () => {
  const result = validateGeminiProxyUrl('http://nu%40me:p%3Ass@1.2.3.4:8080')
  assert.equal(result.ok, true)
  assert.equal(result.username, 'nu@me')
  assert.equal(result.password, 'p:ss')
})

test('keeps malformed percent sequences literal instead of throwing', () => {
  const result = validateGeminiProxyUrl('http://user:p%!x@1.2.3.4:8080')
  assert.equal(result.ok, true)
  assert.equal(result.password, 'p%!x')
})

test('accepts username-only (empty password)', () => {
  const result = validateGeminiProxyUrl('http://user@1.2.3.4:8080')
  assert.equal(result.ok, true)
  assert.equal(result.username, 'user')
  assert.equal(result.password, '')
})

test('rejects empty and scheme-less input', () => {
  assert.equal(validateGeminiProxyUrl('').ok, false)
  assert.equal(validateGeminiProxyUrl(null).ok, false)
  assert.equal(validateGeminiProxyUrl('1.2.3.4:8080').ok, false)
})

test('rejects unsupported scheme', () => {
  const result = validateGeminiProxyUrl('ftp://1.2.3.4:21')
  assert.equal(result.ok, false)
})

test('rejects missing port and out-of-range port', () => {
  assert.equal(validateGeminiProxyUrl('http://1.2.3.4').ok, false)
  assert.equal(validateGeminiProxyUrl('http://1.2.3.4:99999').ok, false)
  assert.equal(validateGeminiProxyUrl('http://1.2.3.4:0').ok, false)
})

test('rejects path, query and fragment', () => {
  assert.equal(validateGeminiProxyUrl('http://1.2.3.4:8080/path').ok, false)
  assert.equal(validateGeminiProxyUrl('http://1.2.3.4:8080?x=1').ok, false)
  assert.equal(validateGeminiProxyUrl('http://1.2.3.4:8080#frag').ok, false)
})

test('rejects socks5 with credentials (Chromium cannot authenticate)', () => {
  const result = validateGeminiProxyUrl('socks5://user:pass@1.2.3.4:1080')
  assert.equal(result.ok, false)
})

test('accepts IPv6 literal host', () => {
  const result = validateGeminiProxyUrl('http://[::1]:7890')
  assert.equal(result.ok, true)
  assert.equal(result.rules, 'http://[::1]:7890')
})
