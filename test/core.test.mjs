import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  GLOBAL_LABEL,
  MAX_CONTEXT_LENGTH,
  PROJECT_LABEL,
  QUESTION_ID,
  buildDependencyQuestion,
  commitStagedDirectory,
  discardStagingDirectory,
  formatIndexUrlForLog,
  interpretUserAnswer,
  normalizeName,
  prepareStagingCopy,
  readManifest,
  recordOverlayRequirements,
  recordRequirement,
  resolveRequestedPackages,
  syncActiveCopy,
  validateIndexUrl,
} from '../lib/core.js'

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-python-deps-test-'))
  try { return fn(dir) } finally { fs.rmSync(dir, { recursive: true, force: true }) }
}

test('module -> pip package mapping and deduplication', () => {
  assert.deepEqual(resolveRequestedPackages(['cryptography'], undefined), { modules: ['cryptography'], packages: ['cryptography'] })
  assert.deepEqual(resolveRequestedPackages(['PIL', 'docx', 'fitz'], undefined).packages, ['Pillow', 'python-docx', 'pymupdf'])
  assert.deepEqual(resolveRequestedPackages(['pypdf', 'yaml'], undefined).packages, ['pypdf', 'PyYAML'])
  assert.deepEqual(resolveRequestedPackages(['cryptography'], ['cryptography', 'Cryptography']).packages, ['cryptography'])
  assert.throws(() => resolveRequestedPackages(['cryptography'], ['cryptography==51']))
  assert.throws(() => resolveRequestedPackages(['a; echo nope']))
  assert.throws(() => resolveRequestedPackages([]))
})

test('index URL validation', () => {
  assert.equal(validateIndexUrl('https://pypi.org/simple/'), 'https://pypi.org/simple/')
  assert.equal(validateIndexUrl('http://127.0.0.1:8000/simple'), 'http://127.0.0.1:8000/simple')
  assert.throws(() => validateIndexUrl('file:///tmp/x'))
  assert.throws(() => validateIndexUrl('not a url'))
  assert.throws(() => validateIndexUrl('https://user:secret@example.com/simple'), /must not contain a username or password/)
  assert.equal(formatIndexUrlForLog('https://user:secret@example.com/simple?token=hidden#frag'), 'https://example.com/simple')
})

test('manifest parsing, pin replacement and comment preservation', () => withTempDir(dir => {
  const manifest = path.join(dir, 'requirements.txt')
  fs.writeFileSync(manifest, [
    '# my packages',
    'cryptography==51.0.1',
    'PyMuPDF==1.0.0 # pinned',
    'pypdf==6.21.4',
    'PyMuPDF==1.0.1',
    '',
  ].join('\n'))
  const entries = readManifest(manifest)
  assert.deepEqual(entries.map(e => [e.name, e.version]), [
    ['cryptography', '51.0.1'],
    ['PyMuPDF', '1.0.0'],
    ['pypdf', '6.21.4'],
  ])
  recordRequirement(manifest, 'PyMuPDF', '1.0.2')
  recordRequirement(manifest, 'pillow', '12.3.0')
  const updated = fs.readFileSync(manifest, 'utf8')
  assert.match(updated, /^# my packages$/m)
  assert.match(updated, /^PyMuPDF==1\.0\.2$/m)
  assert.doesNotMatch(updated, /PyMuPDF==1\.0\.[01]/)
  assert.match(updated, /^pillow==12\.3\.0$/m)
  assert.deepEqual(readManifest(manifest).map(e => e.version), ['51.0.1', '1.0.2', '6.21.4', '12.3.0'])
  assert.deepEqual(readManifest(path.join(dir, 'missing.txt')), [])
}))

test('overlay snapshot records transitives and upgraded versions', () => withTempDir(dir => {
  const manifest = path.join(dir, 'requirements.txt')
  fs.writeFileSync(manifest, [
    'alpha==1.0.0',
    'beta==1.0.0',
    'unrelated==3.0.0',
    '',
  ].join('\n'))
  const recorded = recordOverlayRequirements(manifest, [
    { name: 'alpha', version: '1.0.0' },
    { name: 'Beta', version: '1.1.0' },
    { name: 'beta', version: '1.1.0' },
  ])
  assert.deepEqual(recorded, [
    { name: 'alpha', version: '1.0.0' },
    { name: 'Beta', version: '1.1.0' },
  ])
  assert.deepEqual(readManifest(manifest).map(e => [e.name, e.version]), [
    ['alpha', '1.0.0'],
    ['Beta', '1.1.0'],
    ['unrelated', '3.0.0'],
  ])
  assert.throws(() => recordOverlayRequirements(manifest, [
    { name: 'beta', version: '1.1.0' },
    { name: 'Beta', version: '1.2.0' },
  ]), /multiple versions/)
  assert.throws(() => recordOverlayRequirements(manifest, [{ name: 'beta', version: '1.0;oops' }]), /Invalid distribution metadata/)
}))

test('staged directory swap keeps the live overlay intact until commit', () => withTempDir(dir => {
  const overlay = path.join(dir, 'overlays', 'cp312')
  fs.mkdirSync(overlay, { recursive: true })
  fs.writeFileSync(path.join(overlay, 'old.txt'), 'old')
  const staged = prepareStagingCopy(overlay, overlay)
  assert.notEqual(staged.stagingDir, overlay)
  assert.equal(fs.readFileSync(path.join(overlay, 'old.txt'), 'utf8'), 'old')
  assert.equal(fs.readFileSync(path.join(staged.stagingDir, 'old.txt'), 'utf8'), 'old')

  fs.rmSync(path.join(staged.stagingDir, 'old.txt'))
  fs.writeFileSync(path.join(staged.stagingDir, 'new.txt'), 'new')
  commitStagedDirectory(overlay, staged.stagingDir, staged.backupDir)
  assert.deepEqual(fs.readdirSync(overlay), ['new.txt'])
  assert.equal(fs.existsSync(staged.stagingDir), false)
  assert.equal(fs.existsSync(staged.backupDir), false)

  const abandoned = prepareStagingCopy(overlay, overlay)
  fs.writeFileSync(path.join(abandoned.stagingDir, 'junk.txt'), 'junk')
  discardStagingDirectory(abandoned.stagingDir)
  assert.equal(fs.existsSync(abandoned.stagingDir), false)
  assert.deepEqual(fs.readdirSync(overlay), ['new.txt'])
}))

test('active-copy sync replaces a complete snapshot and writes the pth target', () => withTempDir(dir => {
  const siteDir = path.join(dir, 'site-packages')
  fs.mkdirSync(siteDir, { recursive: true })
  const overlayDir = path.join(dir, 'tools', 'overlays', 'cp312')
  fs.mkdirSync(overlayDir, { recursive: true })
  fs.writeFileSync(path.join(overlayDir, 'a.py'), 'A = 1\n')
  const env = {
    siteDir,
    overlayDir,
    activeDir: path.join(siteDir, 'dsh-local-overlays', 'cp312'),
    pthPath: path.join(siteDir, 'dsh-local-overlay.pth'),
  }
  const first = syncActiveCopy(env)
  assert.equal(first.copied, 1)
  assert.equal(fs.readFileSync(path.join(env.activeDir, 'a.py'), 'utf8'), 'A = 1\n')
  assert.equal(fs.readFileSync(env.pthPath, 'utf8').trim(), env.activeDir)

  fs.rmSync(path.join(overlayDir, 'a.py'))
  fs.writeFileSync(path.join(overlayDir, 'b.py'), 'B = 2\n')
  const second = syncActiveCopy(env)
  assert.equal(second.copied, 1)
  assert.deepEqual(fs.readdirSync(env.activeDir), ['b.py'])
}))

test('normalization follows PEP 503-ish separators', () => {
  assert.equal(normalizeName('PyMuPDF'), 'pymupdf')
  assert.equal(normalizeName('python_docx'), 'python-docx')
  assert.equal(normalizeName('A..B--C'), 'a-b-c')
})

test('question has both destinations and answers map to decisions', () => {
  const q = buildDependencyQuestion({ modules: ['cryptography'], packages: ['cryptography'], context: 'PDF AES' })
  assert.equal(q.id, QUESTION_ID)
  assert.deepEqual(q.options.map(o => o.label), [GLOBAL_LABEL, PROJECT_LABEL])
  assert.match(q.detail, /PDF AES/)
  assert.match(q.question, /cryptography/)
  assert.deepEqual(interpretUserAnswer({ answers: [{ id: QUESTION_ID, selected: [GLOBAL_LABEL] }] }), { kind: 'global' })
  assert.deepEqual(interpretUserAnswer({ answers: [{ id: QUESTION_ID, selected: [PROJECT_LABEL] }] }), { kind: 'project' })
  assert.deepEqual(interpretUserAnswer({ answers: [{ id: QUESTION_ID, selected: [], custom: '先不装' }] }), { kind: 'custom', text: '先不装' })
  assert.deepEqual(interpretUserAnswer({ answers: [{ id: QUESTION_ID, selected: [] }] }), { kind: 'skipped' })
  assert.deepEqual(interpretUserAnswer({ answers: [] }), { kind: 'skipped' })
  assert.equal(interpretUserAnswer({ answers: [{ id: QUESTION_ID, selected: [GLOBAL_LABEL, PROJECT_LABEL] }] }).kind, 'ambiguous')

  const alternate = buildDependencyQuestion({
    modules: ['dotenv'],
    packages: ['python-dotenv'],
    context: 'first line\nsecond line ' + 'x'.repeat(MAX_CONTEXT_LENGTH + 100),
    indexUrl: 'http://mirror.internal/simple?token=hidden',
    toolsDir: 'D:\\custom\\python-tools',
  })
  assert.match(alternate.detail, /pip 索引源: http:\/\/mirror\.internal\/simple/)
  assert.match(alternate.detail, /未加密的 HTTP/)
  assert.doesNotMatch(alternate.detail, /token=hidden/)
  assert.match(alternate.detail, /D:\\custom\\python-tools/)
  assert.doesNotMatch(alternate.detail, /first line\nsecond line/)
  const contextLine = alternate.detail.split('\n').find(line => line.startsWith('场景: '))
  assert.ok(contextLine.length <= '场景: '.length + MAX_CONTEXT_LENGTH)
  assert.match(contextLine, /…$/)
})
