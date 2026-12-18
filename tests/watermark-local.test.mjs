import assert from 'node:assert/strict'
import test from 'node:test'
import { spawnSync } from 'node:child_process'

import { parseLocalResolverOutput, resolveLocalCleanVideoUrl } from '../dist-electron/watermark-local.js'

test('reads the structured result from Python stdout', () => {
  const url = 'https://cdn.example.com/video.mp4?token=abc'
  assert.equal(parseLocalResolverOutput(`[1/4] fetching\n${JSON.stringify({ cleanVideoUrl: url })}\n`), url)
  assert.equal(parseLocalResolverOutput('错误: 没有找到视频'), '')
})

test('runs the bundled script in resolve-only mode', async () => {
  const url = 'https://cdn.example.com/video.mp4'
  const calls = []
  const resolved = await resolveLocalCleanVideoUrl('https://www.doubao.com/thread/test', {
    scriptPath: 'C:/app/scripts/nowatermark_downloader.py',
    execFile: async (command, args, options) => {
      calls.push({ command, args, options })
      return { stdout: JSON.stringify({ cleanVideoUrl: url }), stderr: '' }
    }
  })
  assert.equal(resolved, url)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].args, [
    'C:/app/scripts/nowatermark_downloader.py',
    '--resolve-only',
    'https://www.doubao.com/thread/test'
  ])
  assert.equal(calls[0].options.timeout, 120000)
  assert.equal(calls[0].options.windowsHide, true)
})

test('falls back to the Windows Python launcher when python is missing', async () => {
  const commands = []
  const resolved = await resolveLocalCleanVideoUrl('https://www.doubao.com/thread/test', {
    scriptPath: 'C:/app/scripts/nowatermark_downloader.py',
    execFile: async (command, args) => {
      commands.push([command, args])
      if (commands.length === 1) throw Object.assign(new Error('spawn python ENOENT'), { code: 'ENOENT' })
      return { stdout: JSON.stringify({ cleanVideoUrl: 'https://cdn.example.com/video.mp4' }), stderr: '' }
    }
  })
  assert.equal(resolved, 'https://cdn.example.com/video.mp4')
  assert.deepEqual(commands.map(([command]) => command), ['python', 'py'])
  assert.deepEqual(commands[1][1].slice(0, 2), ['-3', 'C:/app/scripts/nowatermark_downloader.py'])
})

test('Python script accepts both thread and share links but rejects other hosts', () => {
  const python = process.platform === 'win32' ? 'python' : 'python3'
  for (const url of ['https://www.doubao.com/thread/test', 'https://www.dola.com/share/test']) {
    const probe = spawnSync(python, ['-c', [
      'import runpy, sys',
      'module = runpy.run_path("scripts/nowatermark_downloader.py")',
      'main = module["main"]',
      'main.__globals__["http_get"] = lambda url: (_ for _ in ()).throw(RuntimeError("FETCH_CALLED"))',
      'sys.argv = ["nowatermark_downloader.py", "--resolve-only", sys.argv[1]]',
      'main()'
    ].join('; '), url], { encoding: 'utf8' })
    if (probe.error?.code === 'ENOENT') return
    assert.equal(probe.status, 1)
    assert.match(probe.stderr, /FETCH_CALLED/)
  }
})

test('Python script rejects non-Doubao share URLs before fetching', () => {
  const python = process.platform === 'win32' ? 'python' : 'python3'
  const probe = spawnSync(python, ['scripts/nowatermark_downloader.py', '--resolve-only', 'https://example.com/thread/test'], { encoding: 'utf8' })
  if (probe.error?.code === 'ENOENT') return
  assert.equal(probe.status, 1)
  assert.match(probe.stderr, /仅支持豆包或 Dola/)
})

test('surfaces Python failures with actionable stderr', async () => {
  await assert.rejects(
    resolveLocalCleanVideoUrl('https://www.doubao.com/thread/test', {
      scriptPath: 'C:/app/scripts/nowatermark_downloader.py',
      execFile: async () => {
        throw new Error('spawn python ENOENT')
      }
    }),
    /本地去水印错误：spawn python ENOENT/
  )
})
