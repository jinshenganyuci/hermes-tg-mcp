import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, readlink, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { Fault } from '../src/types.js'
import { openSavedFile, relativeFolder, safeName, saveFile } from '../src/storage.js'

const hasCode = (code: string) => (e: unknown) => e instanceof Fault && e.code === code
const linux = { skip: process.platform !== 'linux' && 'requires Linux directory descriptors' }

async function fixture(t: TestContext) {
  const temp = await mkdtemp(join(tmpdir(), 'hermes-download-'))
  t.after(() => rm(temp, { recursive: true, force: true }))
  const root = join(temp, 'downloads')
  const sourceRoot = join(temp, 'tdlib')
  const source = join(sourceRoot, 'documents', 'source.bin')
  await mkdir(root)
  await mkdir(join(sourceRoot, 'documents'), { recursive: true })
  const payload = Buffer.alloc(256 * 1024, 0x5a)
  await writeFile(source, payload)
  const controller = new AbortController()
  const options = {
    root, sourceRoot, source, folder: '频道/软件', name: '程序 1.2.apk', size: payload.length,
    signal: controller.signal, verify: async () => {},
  }
  return { temp, root, sourceRoot, source, payload, controller, options }
}

test('safe filenames preserve ordinary text and extension without MEDIA delimiters', () => {
  assert.equal(safeName('..\\旧目录/程序 1.2.apk'), '程序_1.2.apk')
  assert.equal(safeName('name\nMEDIA:extra.txt'), 'name_MEDIA_extra.txt')
  assert.equal(safeName('...'), 'attachment')
  assert.equal(safeName(''), 'attachment')
  const large = safeName('下载'.repeat(200) + '.apk')
  assert.ok(Buffer.byteLength(large) <= 180 && large.endsWith('.apk'))
})

test('save destinations require safe relative path segments', () => {
  assert.equal(relativeFolder(''), '')
  assert.equal(relativeFolder('频道/软件_2026/版本-1.0'), '频道/软件_2026/版本-1.0')
  for (const invalid of ['/download', '.','..', '外层/../目标', '外层/./目标', '外层//目标', '外层/', '外层\\目录',
    'C:/abc', 'a\x00b', '频道\n', 'x\u202e', 'a b', 'name:more', '~', '下载'.repeat(100)]) {
    assert.throws(() => relativeFolder(invalid), hasCode('DOWNLOAD_FOLDER'), JSON.stringify(invalid))
  }
})

test('save streams exact bytes, checks authorization before publishing and preserves source', linux, async (t) => {
  const { payload, source, options, root } = await fixture(t)
  const destination = join(root, options.folder)
  const filename = '程序_1.2.apk'
  let checked = false
  const path = await saveFile({ ...options, verify: async () => {
    checked = true
    assert.equal((await readdir(destination)).filter((n) => !n.startsWith('.')).length, 0)
  } })
  assert.equal(checked, true)
  assert.equal(path, options.folder + '/' + filename)
  assert.deepEqual(await readdir(destination), [filename])
  assert.deepEqual(await readFile(join(root, path)), payload)
  assert.deepEqual(await readFile(source), payload)
  assert.equal((await stat(join(root, path))).mode & 0o777, 0o600)
  assert.equal((await stat(destination)).mode & 0o777, 0o700)
})

test('collision-safe publishing never replaces an existing file or symlink', linux, async (t) => {
  const { payload, options, root, temp } = await fixture(t)
  const outside = join(temp, 'outside.bin')
  const destination = join(root, options.folder)
  await mkdir(destination, { recursive: true })
  await writeFile(outside, 'keep outside')
  await symlink(outside, join(destination, '程序_1.2.apk'))
  await writeFile(join(destination, '程序_1.2-1.apk'), 'keep inside')
  const paths = await Promise.all([saveFile(options), saveFile(options)])
  assert.deepEqual(paths.sort(), ['频道/软件/程序_1.2-2.apk', '频道/软件/程序_1.2-3.apk'])
  assert.deepEqual(await readFile(join(root, paths[0])), payload)
  assert.deepEqual(await readFile(join(root, paths[1])), payload)
  assert.equal(await readlink(join(destination, '程序_1.2.apk')), outside)
  assert.equal(await readFile(join(destination, '程序_1.2-1.apk'), 'utf8'), 'keep inside')
  assert.equal(await readFile(outside, 'utf8'), 'keep outside')
  assert.ok((await readdir(destination)).every((n) => !n.startsWith('.')))
})

test('save rejects cache escapes, symlink directories and symlink files', linux, async (t) => {
  const { options, temp, source, root, sourceRoot } = await fixture(t)
  await assert.rejects(saveFile({ ...options, source: join(temp, 'outside.bin') }), hasCode('DOWNLOAD_SOURCE'))
  await assert.rejects(saveFile({ ...options, size: options.size - 1 }), hasCode('DOWNLOAD_SOURCE'))
  await symlink(source, join(sourceRoot, 'source-link'))
  await assert.rejects(saveFile({ ...options, source: join(sourceRoot, 'source-link') }), hasCode('DOWNLOAD_STORAGE'))
  await symlink(join(sourceRoot, 'documents'), join(sourceRoot, 'directory-link'))
  await assert.rejects(saveFile({ ...options, source: join(sourceRoot, 'directory-link', 'source.bin') }), hasCode('DOWNLOAD_STORAGE'))
  await symlink(sourceRoot, join(root, 'saved-link'))
  await assert.rejects(saveFile({ ...options, folder: 'saved-link/child' }), hasCode('DOWNLOAD_STORAGE'))
  assert.ok(!(await readdir(sourceRoot)).includes('child'))
  assert.deepEqual(await readdir(root), ['saved-link'])
})

test('save removes temporary files if final permission check fails, cancelled or target renamed', linux, async (t) => {
  const { controller, options, root, temp } = await fixture(t)
  const destination = join(root, options.folder)
  await assert.rejects(saveFile({ ...options, verify: async () => {
    throw new Fault('DENIED', '会员状态已改变', 403)
  } }), hasCode('DENIED'))
  assert.deepEqual(await readdir(destination), [])

  await assert.rejects(saveFile({ ...options, verify: async () => controller.abort() }), hasCode('DOWNLOAD_CANCELLED'))
  assert.deepEqual(await readdir(destination), [])

  const moved = join(temp, 'moved')
  await assert.rejects(saveFile({ ...options, signal: new AbortController().signal, verify: async () => {
    await rename(destination, moved)
    await mkdir(destination)
  } }), hasCode('DOWNLOAD_FOLDER'))
  assert.deepEqual(await readdir(moved), [])
  assert.deepEqual(await readdir(destination), [])
})

test('open verified file rejects path aliases, a symlink directory and same-sized replacements', linux, async (t) => {
  const { options, root, payload, temp } = await fixture(t)
  let identity = ''
  const relativePath = await saveFile({ ...options, onIdentity: (value) => { identity = value } })
  assert.ok(identity)
  const opened = await openSavedFile(root, relativePath, identity)
  try {
    assert.deepEqual(await opened.readFile(), payload)
  } finally {
    await opened.close()
  }
  await assert.rejects(openSavedFile(root, '/' + relativePath, identity), hasCode('DOWNLOAD_FILE'))
  await assert.rejects(openSavedFile(root, 'foo/../' + relativePath, identity), hasCode('DOWNLOAD_FILE'))
  await assert.rejects(openSavedFile(root, relativePath, 'wrong identity'), hasCode('DOWNLOAD_FILE'))

  const finalPath = join(root, relativePath)
  const original = join(temp, 'original')
  await rename(finalPath, original)
  await symlink(original, finalPath)
  await assert.rejects(openSavedFile(root, relativePath, identity), hasCode('DOWNLOAD_FILE'))
  await rm(finalPath)
  await writeFile(finalPath, payload)
  await assert.rejects(openSavedFile(root, relativePath, identity), hasCode('DOWNLOAD_FILE'))

  const moved = join(temp, 'moved')
  const folder = join(root, options.folder)
  await rename(folder, moved)
  await symlink(moved, folder)
  await assert.rejects(openSavedFile(root, relativePath, identity), hasCode('DOWNLOAD_FILE'))
})

test('open verified file rejects in-place modification', linux, async (t) => {
  const { options, root, payload } = await fixture(t)
  let identity = ''
  const relativePath = await saveFile({ ...options, onIdentity: (value) => { identity = value } })
  await writeFile(join(root, relativePath), Buffer.alloc(payload.length, 0x2a))
  await assert.rejects(openSavedFile(root, relativePath, identity), hasCode('DOWNLOAD_FILE'))
})
