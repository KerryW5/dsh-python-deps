/**
 * Pure filesystem / subprocess helpers for the DSH Python dependency plugin.
 *
 * No DSH imports live here, so these functions can be tested with plain Node.
 *
 * The layout matches ~/.dsh/python-tools/ensure-python.ps1:
 *   persistent overlay : <dsh-home>/python-tools/overlays/<tag>
 *   manifest           : <dsh-home>/python-tools/requirements.txt
 *   pip log            : <dsh-home>/python-tools/pip-install.log
 *   runtime active copy: <site-packages>/dsh-local-overlays/<tag>
 *   pth                : <site-packages>/dsh-local-overlay.pth -> runtime active copy
 *
 * The active copy must be inside the DSH runtime's own site-packages. A sandboxed
 * DSH Python cannot read the persistent overlay in the user's home directory,
 * and turns packages there into empty namespace packages.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'

export const PTH_FILENAME = 'dsh-local-overlay.pth'
export const ACTIVE_DIRNAME = 'dsh-local-overlays'
export const DEFAULT_MAX_WAIT_MS = 300_000
export const DEFAULT_NET_TIMEOUT_SEC = 15
export const OUTPUT_LIMIT_BYTES = 1_048_576
export const MAX_PACKAGES = 20
export const MAX_SPEC_LENGTH = 120
export const MAX_CONTEXT_LENGTH = 500

export const QUESTION_ID = 'python-deps-destination'
export const GLOBAL_LABEL = '装到 DSH 全局环境'
export const PROJECT_LABEL = '让 DS 在当前项目里 pip install'

const PACKAGE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const MODULE_RE = /^[A-Za-z_][A-Za-z0-9_.]*$/

/** Distribution name (normalized) -> import name candidates. */
export const IMPORT_CANDIDATES = Object.freeze({
  'pillow': ['PIL'],
  'pymupdf': ['pymupdf', 'fitz'],
  'pyyaml': ['yaml'],
  'python-docx': ['docx'],
  'python-pptx': ['pptx'],
  'beautifulsoup4': ['bs4'],
  'opencv-python': ['cv2'],
  'opencv-python-headless': ['cv2'],
  'pycryptodome': ['Crypto'],
  'pycryptodomex': ['Cryptodome'],
  'scikit-learn': ['sklearn'],
  'python-dateutil': ['dateutil'],
  'pypdf2': ['PyPDF2'],
  'pdfplumber': ['pdfplumber'],
  'pypdfium2': ['pypdfium2'],
  'pytesseract': ['pytesseract'],
  'pdf2image': ['pdf2image'],
  'matplotlib': ['matplotlib'],
  'numpy': ['numpy'],
  'pandas': ['pandas'],
  'lxml': ['lxml'],
  'openpyxl': ['openpyxl'],
  'xlsxwriter': ['xlsxwriter'],
  'requests': ['requests'],
  'httpx': ['httpx'],
  'pydantic': ['pydantic'],
  'pytest': ['pytest'],
  'reportlab': ['reportlab'],
  'markitdown': ['markitdown'],
})

/** Lowercase import name -> pip distribution name, for ModuleNotFoundError messages. */
const MODULE_TO_PACKAGE = Object.freeze({
  'cryptography': 'cryptography',
  'pymupdf': 'pymupdf',
  'fitz': 'pymupdf',
  'pil': 'Pillow',
  'yaml': 'PyYAML',
  'docx': 'python-docx',
  'pptx': 'python-pptx',
  'bs4': 'beautifulsoup4',
  'cv2': 'opencv-python',
  'sklearn': 'scikit-learn',
  'crypto': 'pycryptodome',
  'cryptodome': 'pycryptodomex',
  'dateutil': 'python-dateutil',
  'pypdf': 'pypdf',
  'pypdf2': 'PyPDF2',
  'pdfplumber': 'pdfplumber',
  'pypdfium2': 'pypdfium2',
  'pytesseract': 'pytesseract',
  'pdf2image': 'pdf2image',
  'matplotlib': 'matplotlib',
  'numpy': 'numpy',
  'pandas': 'pandas',
  'lxml': 'lxml',
  'openpyxl': 'openpyxl',
  'xlsxwriter': 'XlsxWriter',
  'requests': 'requests',
  'httpx': 'httpx',
  'pydantic': 'pydantic',
  'pytest': 'pytest',
  'reportlab': 'reportlab',
  'markitdown': 'markitdown',
  'fpdf': 'fpdf2',
  'magic': 'python-magic',
  'docx2pdf': 'docx2pdf',
})

export function normalizeName(name) {
  return String(name).toLowerCase().replace(/[-_.]+/g, '-')
}

export function getImportCandidates(packageName) {
  const key = normalizeName(packageName)
  if (Object.prototype.hasOwnProperty.call(IMPORT_CANDIDATES, key)) {
    return [...IMPORT_CANDIDATES[key]]
  }
  return [String(packageName).replace(/[-_.]+/g, '_')]
}

export function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Build a child environment without credential-shaped or DSH_* ambient facts.
 * PIP_INDEX_URL and proxy settings are retained because they are intentional pip config.
 */
function childEnvironment(extra = {}) {
  const env = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue
    if (/^(DSH_)|(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)/i.test(key)) continue
    env[key] = value
  }
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key]
    else env[key] = value
  }
  return env
}

function readRuntimePythonVersion(runtimeDir, pythonExe) {
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(runtimeDir, 'runtime.json'), 'utf8'))
    if (typeof meta.python === 'string' && /^\d+\.\d+/.test(meta.python)) return meta.python.trim()
  } catch { /* fall back to asking the interpreter */ }
  const probe = spawnSync(pythonExe, ['-c', "import sys; print('%d.%d.%d' % sys.version_info[:3])"], {
    encoding: 'utf8', windowsHide: true, timeout: 15_000, env: childEnvironment(),
  })
  if (probe.status === 0) {
    const version = String(probe.stdout).trim().split(/\r?\n/).pop()
    if (/^\d+\.\d+/.test(version)) return version
  }
  return null
}

/**
 * Locate DSH's bundled Python runtime and derive all plugin paths from it.
 * The primary runtime is preferred; the layout is versioned by cpXY.
 */
export function resolveEnvironment(options = {}) {
  const dshHome = options.dshHome || process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  const runtimesRoot = path.join(dshHome, 'dsh-runtimes')
  let runtimeDirs = []
  try {
    runtimeDirs = fs.readdirSync(runtimesRoot, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => path.join(runtimesRoot, entry.name))
  } catch (error) {
    throw new Error(`Cannot read DSH runtimes directory ${runtimesRoot}: ${messageOf(error)}`)
  }
  runtimeDirs.sort((a, b) => {
    const ap = path.basename(a) === 'dsh-primary-runtime' ? 0 : 1
    const bp = path.basename(b) === 'dsh-primary-runtime' ? 0 : 1
    return ap - bp || a.localeCompare(b)
  })

  let chosen = null
  for (const runtimeDir of runtimeDirs) {
    const pythonRoot = path.join(runtimeDir, 'dependencies', 'python')
    const pythonExe = process.platform === 'win32'
      ? path.join(pythonRoot, 'python.exe')
      : path.join(pythonRoot, 'bin', 'python3')
    if (!fs.existsSync(pythonExe)) continue
    const pythonVersion = readRuntimePythonVersion(runtimeDir, pythonExe)
    if (pythonVersion === null) continue
    const versionMatch = /^(\d+)\.(\d+)/.exec(pythonVersion)
    if (versionMatch === null) continue
    const tag = `cp${versionMatch[1]}${versionMatch[2]}`

    let siteDir = null
    if (process.platform === 'win32') {
      siteDir = path.join(pythonRoot, 'Lib', 'site-packages')
    } else {
      const probe = spawnSync(pythonExe, ['-c', "import sysconfig; print(sysconfig.get_paths()['purelib'])"], {
        encoding: 'utf8', windowsHide: true, timeout: 15_000, env: childEnvironment(),
      })
      if (probe.status === 0) siteDir = String(probe.stdout).trim().split(/\r?\n/).pop()
    }
    if (!siteDir || !fs.existsSync(siteDir)) continue

    const toolsDir = options.toolsDir || path.join(dshHome, 'python-tools')
    chosen = {
      dshHome,
      runtimeDir,
      pythonRoot,
      pythonExe,
      pythonVersion,
      tag,
      siteDir,
      toolsDir,
      manifestPath: path.join(toolsDir, 'requirements.txt'),
      overlayDir: path.join(toolsDir, 'overlays', tag),
      logPath: path.join(toolsDir, 'pip-install.log'),
      activeDir: path.join(siteDir, ACTIVE_DIRNAME, tag),
      pthPath: path.join(siteDir, PTH_FILENAME),
    }
    break
  }
  if (chosen === null) {
    throw new Error(`No usable DSH Python runtime found under ${runtimesRoot}. Run DSH once so its Python runtime is provisioned.`)
  }
  return chosen
}

export function readManifest(manifestPath) {
  if (!fs.existsSync(manifestPath)) return []
  const text = fs.readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, '')
  const entries = []
  const seen = new Set()
  for (let lineNo = 0; lineNo < text.split(/\r?\n/).length; lineNo++) {
    let s = text.split(/\r?\n/)[lineNo].trim()
    if (s.length === 0 || s.startsWith('#')) continue
    const hash = s.indexOf('#')
    if (hash >= 0) s = s.slice(0, hash).trim()
    if (s.length === 0) continue
    const match = /^([A-Za-z0-9][A-Za-z0-9._-]*)\s*==\s*([^\s;]+)$/.exec(s)
    if (match === null) {
      throw new Error(`Unsupported requirement line in ${manifestPath}: '${s}'. Use pinned 'name==version' lines created by the plugin or ensure-python.ps1.`)
    }
    const key = normalizeName(match[1])
    if (seen.has(key)) continue
    seen.add(key)
    entries.push({ name: match[1], version: match[2], line: lineNo + 1 })
  }
  return entries
}

/** Update or append one pinned requirement while preserving comments and other lines. */
export function recordRequirement(manifestPath, name, version) {
  const lines = fs.existsSync(manifestPath)
    ? fs.readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)
    : [
        '# Extra Python packages for the DSH runtime overlay.',
        '# Format: name==version (written by the python-deps plugin).',
      ]
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  const wanted = normalizeName(name)
  const newLine = `${name}==${version}`
  const output = []
  let replaced = false
  for (const line of lines) {
    const s = line.trim()
    if (s.length > 0 && !s.startsWith('#')) {
      const m = /^([A-Za-z0-9][A-Za-z0-9._-]*)/.exec(s)
      if (m !== null && normalizeName(m[1]) === wanted) {
        if (!replaced) {
          output.push(newLine)
          replaced = true
        }
        // drop any duplicate line for the same distribution
        continue
      }
    }
    output.push(line)
  }
  if (!replaced) output.push(newLine)
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true })
  fs.writeFileSync(manifestPath, output.join(os.EOL) + os.EOL, 'utf8')
}

export function resolveRequestedPackages(modules, packages) {
  if (!Array.isArray(modules) || modules.length === 0) {
    throw new Error('modules must contain at least one missing Python import name')
  }
  const cleanModules = []
  for (const raw of modules) {
    const s = String(raw).trim()
    if (s.length === 0) continue
    if (s.length > MAX_SPEC_LENGTH || !MODULE_RE.test(s)) {
      throw new Error(`Invalid Python import name '${s}'. Pass only the module name from the traceback, e.g. cryptography or PIL.`)
    }
    if (!cleanModules.includes(s)) cleanModules.push(s)
  }
  if (cleanModules.length === 0) throw new Error('modules must contain at least one missing Python import name')
  if (cleanModules.length > MAX_PACKAGES) throw new Error(`Too many module names (max ${MAX_PACKAGES})`)

  let supplied = []
  if (Array.isArray(packages)) {
    supplied = packages.map(raw => String(raw).trim()).filter(s => s.length > 0)
  }
  let cleanPackages = supplied.length > 0
    ? supplied
    : cleanModules.map(m => {
        const key = m.toLowerCase()
        return Object.prototype.hasOwnProperty.call(MODULE_TO_PACKAGE, key)
          ? MODULE_TO_PACKAGE[key]
          : m.split('.')[0]
      })

  const result = []
  const seen = new Set()
  for (const pkg of cleanPackages) {
    if (pkg.length > MAX_SPEC_LENGTH || !PACKAGE_RE.test(pkg)) {
      throw new Error(`Invalid pip distribution name '${pkg}'. Pass bare package names like cryptography or PyMuPDF; version pinning is automatic.`)
    }
    const key = normalizeName(pkg)
    if (seen.has(key)) continue
    seen.add(key)
    result.push(pkg)
  }
  if (result.length > MAX_PACKAGES) throw new Error(`Too many pip packages (max ${MAX_PACKAGES})`)
  return { modules: cleanModules, packages: result }
}

export function validateIndexUrl(indexUrl) {
  let parsed
  try {
    parsed = new URL(indexUrl)
  } catch {
    throw new Error(`Invalid index URL: ${indexUrl}`)
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('index_url must use http:// or https://')
  }
  if (parsed.username || parsed.password) {
    throw new Error('index_url must not contain a username or password; configure pip credentials with pip config or environment variables instead')
  }
  return parsed.href
}

/** Strip credentials and query tokens before an index URL is written to a log. */
export function formatIndexUrlForLog(indexUrl) {
  try {
    const parsed = new URL(indexUrl)
    parsed.username = ''
    parsed.password = ''
    parsed.search = ''
    parsed.hash = ''
    return parsed.href
  } catch {
    return '(invalid index URL)'
  }
}

const QUERY_CODE = `
import importlib, importlib.metadata as md, json, sys

def discover_modules(dist):
    try:
        raw = dist.read_text('top_level.txt') or ''
    except Exception:
        raw = ''
    found = []
    for line in raw.splitlines():
        name = line.strip()
        if name and name not in found:
            found.append(name)
    if found:
        return found
    for file in dist.files or []:
        parts = file.parts
        if len(parts) == 0:
            continue
        if len(parts) == 1:
            name = parts[0]
            mod = name[:-3] if name.endswith('.py') else name.split('.')[0]
        else:
            mod = parts[0]
        if not mod or mod == '__pycache__' or mod.endswith(('.dist-info', '.data')):
            continue
        if mod not in found:
            found.append(mod)
    return found

payload = json.loads(sys.argv[1])
out = []
for item in payload:
    name = item['name']
    mods = item.get('imports') or []
    version = None
    dist_name = name
    err = ''
    try:
        dist = md.distribution(name)
        version = dist.version
        dist_name = dist.metadata.get('Name') or name
    except md.PackageNotFoundError:
        pass
    except Exception as exc:
        err = type(exc).__name__ + ': ' + str(exc)
    import_ok = False
    if version is not None:
        if item.get('discoverImports'):
            try:
                for mod in discover_modules(dist):
                    if mod not in mods:
                        mods.append(mod)
            except Exception as exc:
                if not err:
                    err = type(exc).__name__ + ': ' + str(exc)
        last = ''
        for mod in mods:
            try:
                importlib.import_module(mod)
                import_ok = True
                break
            except Exception as exc:
                last = type(exc).__name__ + ': ' + str(exc)
        if not import_ok:
            err = last
    out.append({'name': dist_name, 'version': version, 'importOk': import_ok, 'error': err})
print(json.dumps(out))
`.trim()

/**
 * Query distributions and try importing their modules with the DSH Python.
 * Pass overlayDir to resolve from the persistent overlay instead of the runtime active copy.
 */
export function queryPackages(env, items, options = {}) {
  if (!Array.isArray(items) || items.length === 0) return []
  const child = childEnvironment({ PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' })
  delete child.PYTHONPATH
  if (options.overlayDir) {
    const old = process.env.PYTHONPATH
    child.PYTHONPATH = old ? options.overlayDir + path.delimiter + old : options.overlayDir
  }
  const result = spawnSync(env.pythonExe, ['-c', QUERY_CODE, JSON.stringify(items)], {
    cwd: fs.existsSync(env.toolsDir) ? env.toolsDir : os.homedir(),
    env: child,
    encoding: 'utf8',
    windowsHide: true,
    timeout: options.timeoutMs ?? 20_000,
    maxBuffer: 4 * 1024 * 1024,
  })
  if (result.error) throw new Error(`Could not run DSH Python for package status: ${messageOf(result.error)}`)
  if (result.status !== 0) {
    throw new Error(`DSH Python package-status query failed (exit ${result.status}): ${String(result.stderr || '').trim().slice(-1200)}`)
  }
  const lines = String(result.stdout || '').trim().split(/\r?\n/).filter(Boolean)
  try {
    return JSON.parse(lines[lines.length - 1])
  } catch (error) {
    throw new Error(`Unexpected package-status output: ${messageOf(error)}: ${lines.slice(-3).join(' | ').slice(0, 1200)}`)
  }
}

const LIST_OVERLAY_CODE = `
import importlib.metadata as md, json, sys
out = []
for dist in md.distributions(path=[sys.argv[1]]):
    try:
        name = dist.metadata.get('Name') or ''
        version = dist.version or ''
    except Exception:
        continue
    if name and version:
        out.append({'name': name, 'version': version})
print(json.dumps(out))
`.trim()

/** List every installed distribution in the persistent overlay, without importing any package. */
export function listOverlayDistributions(env, options = {}) {
  const child = childEnvironment({ PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' })
  delete child.PYTHONPATH
  const result = spawnSync(env.pythonExe, ['-c', LIST_OVERLAY_CODE, env.overlayDir], {
    cwd: fs.existsSync(env.toolsDir) ? env.toolsDir : os.homedir(),
    env: child,
    encoding: 'utf8',
    windowsHide: true,
    timeout: options.timeoutMs ?? 20_000,
    maxBuffer: 4 * 1024 * 1024,
  })
  if (result.error) throw new Error(`Could not inspect the persistent overlay with DSH Python: ${messageOf(result.error)}`)
  if (result.status !== 0) {
    throw new Error(`Persistent overlay listing failed (exit ${result.status}): ${String(result.stderr || '').trim().slice(-1200)}`)
  }
  const lines = String(result.stdout || '').trim().split(/\r?\n/).filter(Boolean)
  try {
    const parsed = JSON.parse(lines[lines.length - 1])
    if (!Array.isArray(parsed)) throw new Error('expected an array')
    return parsed
  } catch (error) {
    throw new Error(`Unexpected persistent overlay listing: ${messageOf(error)}: ${lines.slice(-3).join(' | ').slice(0, 1200)}`)
  }
}

/**
 * Snapshot all distributions currently present in the overlay into requirements.txt.
 * This records transitives and upgrades too, not only the top-level package requested.
 */
export function recordOverlayRequirements(manifestPath, distributions) {
  const seen = new Map()
  for (const item of distributions) {
    const name = String(item && item.name || '').trim()
    const version = String(item && item.version || '').trim()
    if (!PACKAGE_RE.test(name) || !/^[^\s;]+$/.test(version)) {
      throw new Error(`Invalid distribution metadata in overlay: name='${name}', version='${version}'`)
    }
    const key = normalizeName(name)
    const previous = seen.get(key)
    if (previous !== undefined) {
      if (previous.version !== version) {
        throw new Error(`Overlay contains multiple versions of ${name}: ${previous.version} and ${version}. Repair the overlay before recording it.`)
      }
      continue
    }
    seen.set(key, { name, version })
  }
  const entries = [...seen.values()].sort((a, b) => normalizeName(a.name).localeCompare(normalizeName(b.name)))
  for (const entry of entries) recordRequirement(manifestPath, entry.name, entry.version)
  return entries
}

const IMPORT_CHECK_CODE = `
import importlib, json, sys
mods = json.loads(sys.argv[1])
out = []
for mod in mods:
    try:
        importlib.import_module(mod)
        out.append({'module': mod, 'ok': True, 'error': ''})
    except Exception as exc:
        out.append({'module': mod, 'ok': False, 'error': type(exc).__name__ + ': ' + str(exc)})
print(json.dumps(out))
`.trim()

/** Import the actual missing module names with the runtime Python, after the overlay is attached. */
export function verifyImports(env, modules, options = {}) {
  const child = childEnvironment({ PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' })
  delete child.PYTHONPATH
  const result = spawnSync(env.pythonExe, ['-c', IMPORT_CHECK_CODE, JSON.stringify(modules)], {
    cwd: fs.existsSync(env.toolsDir) ? env.toolsDir : os.homedir(),
    env: child,
    encoding: 'utf8',
    windowsHide: true,
    timeout: options.timeoutMs ?? 30_000,
    maxBuffer: 4 * 1024 * 1024,
  })
  if (result.error) throw new Error(`Could not run the DSH Python import check: ${messageOf(result.error)}`)
  if (result.status !== 0) {
    throw new Error(`DSH Python import check failed (exit ${result.status}): ${String(result.stderr || '').trim().slice(-1200)}`)
  }
  const lines = String(result.stdout || '').trim().split(/\r?\n/).filter(Boolean)
  try {
    return JSON.parse(lines[lines.length - 1])
  } catch (error) {
    throw new Error(`Unexpected import-check output: ${messageOf(error)}: ${lines.slice(-3).join(' | ').slice(0, 1200)}`)
  }
}

function stagingPaths(targetDir) {
  const token = randomUUID()
  const parent = path.dirname(targetDir)
  const base = path.basename(targetDir)
  return {
    stagingDir: path.join(parent, `.${base}.staging-${token}`),
    backupDir: path.join(parent, `.${base}.backup-${token}`),
  }
}

/** Copy sourceDir to a private sibling directory; the live target is untouched. */
export function prepareStagingCopy(sourceDir, targetDir) {
  fs.mkdirSync(path.dirname(targetDir), { recursive: true })
  const staged = stagingPaths(targetDir)
  try {
    if (fs.existsSync(sourceDir)) fs.cpSync(sourceDir, staged.stagingDir, { recursive: true, force: true })
    else fs.mkdirSync(staged.stagingDir, { recursive: true })
    return staged
  } catch (error) {
    discardStagingDirectory(staged.stagingDir)
    throw error
  }
}

/** Replace targetDir with an already prepared staging directory, restoring the old copy on failure. */
export function commitStagedDirectory(targetDir, stagingDir, backupDir) {
  if (!fs.existsSync(stagingDir)) throw new Error(`Staged directory not found: ${stagingDir}`)
  let movedExisting = false
  try {
    if (fs.existsSync(targetDir)) {
      fs.renameSync(targetDir, backupDir)
      movedExisting = true
    }
    fs.renameSync(stagingDir, targetDir)
  } catch (error) {
    if (movedExisting && !fs.existsSync(targetDir) && fs.existsSync(backupDir)) {
      try {
        fs.renameSync(backupDir, targetDir)
      } catch (restoreError) {
        throw new Error(`Could not replace ${targetDir}: ${messageOf(error)}; restoring the previous copy also failed: ${messageOf(restoreError)} (it remains at ${backupDir})`)
      }
    }
    throw new Error(`Could not replace ${targetDir}: ${messageOf(error)}`)
  }
  if (movedExisting) {
    try { fs.rmSync(backupDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }) } catch { /* stale backup is harmless */ }
  }
}

/** Best-effort cleanup for an uncommitted staging directory. */
export function discardStagingDirectory(stagingDir) {
  if (!stagingDir) return
  try { fs.rmSync(stagingDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }) } catch { /* best effort */ }
}

/**
 * Copy the persistent overlay to the runtime's own site-packages and point the .pth there.
 * The copy is derived state: it is safe to delete and recreate on DSH upgrades.
 */
export function syncActiveCopy(env) {
  if (!fs.existsSync(env.siteDir)) throw new Error(`DSH Python site-packages directory not found: ${env.siteDir}`)
  fs.mkdirSync(env.overlayDir, { recursive: true })
  const staged = prepareStagingCopy(env.overlayDir, env.activeDir)
  try {
    commitStagedDirectory(env.activeDir, staged.stagingDir, staged.backupDir)
  } catch (error) {
    discardStagingDirectory(staged.stagingDir)
    throw error
  }
  const copied = fs.readdirSync(env.activeDir).length
  fs.writeFileSync(env.pthPath, env.activeDir + os.EOL, 'utf8')
  return { activeDir: env.activeDir, pthPath: env.pthPath, copied }
}

export function getStatus(env) {
  const manifest = readManifest(env.manifestPath)
  const results = queryPackages(env, manifest.map(item => ({ name: item.name, imports: getImportCandidates(item.name), discoverImports: true })))
  const pthContent = fs.existsSync(env.pthPath) ? fs.readFileSync(env.pthPath, 'utf8').trim() : null
  const activeExists = fs.existsSync(env.activeDir)
  const overlayExists = fs.existsSync(env.overlayDir)
  const pthOk = activeExists && pthContent === env.activeDir
  const requirements = manifest.map((item, index) => {
    const st = results[index] || { version: null, importOk: false, error: '' }
    return {
      name: item.name,
      requiredVersion: item.version,
      installedVersion: st.version ?? null,
      importOk: Boolean(st.importOk),
      ok: st.version === item.version && Boolean(st.importOk),
      error: st.error || '',
    }
  })
  return {
    pythonExe: env.pythonExe,
    pythonVersion: env.pythonVersion,
    tag: env.tag,
    toolsDir: env.toolsDir,
    overlayDir: env.overlayDir,
    activeDir: env.activeDir,
    pthPath: env.pthPath,
    manifestPath: env.manifestPath,
    logPath: env.logPath,
    overlayExists,
    activeExists,
    pthOk,
    pthContent,
    requirements,
  }
}

export function formatStatus(status, extraError = '') {
  const lines = [
    `DSH Python : ${status.pythonExe}`,
    `Version    : ${status.pythonVersion} (${status.tag})`,
    `Overlay    : ${status.overlayDir}${status.overlayExists ? '' : ' [missing]'}`,
    `Active copy: ${status.activeDir}${status.activeExists ? '' : ' [missing]'}`,
    `PTH        : ${status.pthOk ? 'attached' : 'NOT attached correctly'} (${status.pthPath})`,
    `Manifest   : ${status.manifestPath}`,
    `Pip log    : ${status.logPath}`,
  ]
  if (status.pthContent !== null && !status.pthOk) lines.push(`PTH content: ${status.pthContent}`)
  if (status.requirements.length === 0) {
    lines.push('Requirements: none pinned in requirements.txt.')
  } else {
    lines.push('Requirements:')
    for (const req of status.requirements) {
      if (req.ok) {
        lines.push(`  OK   ${req.name}==${req.requiredVersion} (import OK)`)
      } else if (req.installedVersion === null) {
        lines.push(`  MISSING ${req.name}==${req.requiredVersion}${req.error ? ' (' + req.error + ')' : ''}`)
      } else {
        lines.push(`  FAIL ${req.name}: want ${req.requiredVersion}, found ${req.installedVersion}, importOk=${req.importOk}${req.error ? ' (' + req.error + ')' : ''}`)
      }
    }
  }
  if (extraError) lines.push(`Startup/sync error: ${extraError}`)
  return lines.join('\n')
}

export function buildDependencyQuestion({ modules, packages, context = '', indexUrl = null, toolsDir = null }) {
  const moduleText = modules.join(', ')
  const packageText = packages.join(', ')
  const shortContext = String(context).replace(/\s+/g, ' ').trim()
  const displayContext = shortContext.length > MAX_CONTEXT_LENGTH
    ? shortContext.slice(0, MAX_CONTEXT_LENGTH - 1) + '…'
    : shortContext
  let indexLine = ''
  if (indexUrl) {
    const safeIndex = formatIndexUrlForLog(indexUrl)
    let warning = ''
    try { if (new URL(indexUrl).protocol === 'http:') warning = '（未加密的 HTTP 连接）' } catch { /* already validated */ }
    indexLine = `pip 索引源: ${safeIndex}${warning}`
  }
  const overlayDescription = toolsDir
    ? `${toolsDir} 的持久 overlay，再同步到 DSH runtime 自己的 site-packages`
    : 'DSH home 下的 python-tools 持久 overlay（默认 ~/.dsh/python-tools），再同步到 DSH runtime 自己的 site-packages'
  const detail = [
    `缺失的 import: ${moduleText}`,
    `将安装的 pip 包: ${packageText}`,
    indexLine,
    displayContext ? `场景: ${displayContext}` : '',
    '',
    `全局：插件安装到 ${overlayDescription}。所有项目可用；runtime 重建后插件启动时会从持久 overlay 恢复（不会自动联网重装缺失的包）。`,
    '当前项目：不修改 DSH 的 Python，授权 DS 只在当前 workspace 内创建 venv 或安装到项目目录。',
  ].filter(Boolean).join('\n')
  return {
    id: QUESTION_ID,
    header: 'Python 缺少依赖',
    question: `Python 缺少 ${moduleText}（pip 包：${packageText}）。要装到哪里？`,
    detail,
    options: [
      {
        label: GLOBAL_LABEL,
        description: '由插件安装到 DSH 自带 Python（持久 overlay + runtime 活跃副本），所有会话可用。',
      },
      {
        label: PROJECT_LABEL,
        description: '由 DS 在当前 workspace 里用 pip / venv 安装，不改 DSH 自带 Python。',
      },
    ],
  }
}

export function interpretUserAnswer(result) {
  const answers = result && Array.isArray(result.answers) ? result.answers : []
  const item = answers.find(a => a && a.id === QUESTION_ID)
  if (!item) return { kind: 'skipped' }
  const custom = typeof item.custom === 'string' ? item.custom.trim() : ''
  if (custom.length > 0) return { kind: 'custom', text: custom }
  const selected = Array.isArray(item.selected) ? item.selected : []
  const global = selected.includes(GLOBAL_LABEL)
  const project = selected.includes(PROJECT_LABEL)
  if (global && !project) return { kind: 'global' }
  if (project && !global) return { kind: 'project' }
  if (!global && !project) return { kind: 'skipped' }
  return { kind: 'ambiguous', selected }
}

/**
 * Start pip install into the persistent overlay.
 * pip works on a private copy; the live overlay is replaced only after pip exits
 * successfully, so failed, cancelled or timed-out installs leave it untouched.
 * Output is written to pip-install.log as it arrives and forwarded to onOutput.
 */
export function startPipInstall(env, packages, options = {}) {
  const {
    indexUrl = null,
    maxWaitMs = DEFAULT_MAX_WAIT_MS,
    netTimeoutSec = DEFAULT_NET_TIMEOUT_SEC,
    onOutput = null,
  } = options
  fs.mkdirSync(env.toolsDir, { recursive: true })
  const { stagingDir, backupDir } = prepareStagingCopy(env.overlayDir, env.overlayDir)
  const args = [
    '-m', 'pip', 'install', '--target', stagingDir, '--upgrade',
    '--only-binary=:all:', '--disable-pip-version-check', '--no-input',
    '--progress-bar', 'off', '--timeout', String(netTimeoutSec), '--retries', '1',
  ]
  if (indexUrl) args.push('--index-url', indexUrl)
  args.push(...packages)

  const header = `[${new Date().toISOString()}] pip install ${packages.join(' ')} -> ${env.overlayDir}${indexUrl ? ' (index: ' + formatIndexUrlForLog(indexUrl) + ')' : ''}\n`
  try {
    fs.writeFileSync(env.logPath, header, 'utf8')
  } catch (error) {
    discardStagingDirectory(stagingDir)
    throw error
  }

  let child
  try {
    child = spawn(env.pythonExe, args, {
      cwd: fs.existsSync(env.toolsDir) ? env.toolsDir : os.homedir(),
      env: childEnvironment(),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (error) {
    discardStagingDirectory(stagingDir)
    const message = `Could not start DSH Python pip: ${messageOf(error)}\n`
    try { fs.appendFileSync(env.logPath, message, 'utf8') } catch { /* best effort */ }
    return { done: Promise.resolve({ ok: false, exitCode: null, timedOut: false, cancelled: false, spawnError: messageOf(error), tail: message, logPath: env.logPath }), cancel: () => {}, args, logPath: env.logPath }
  }

  let tail = ''
  let cancelled = false
  let timedOut = false
  let finished = false
  const append = (text) => {
    if (!text) return
    tail = (tail + text).slice(-12_000)
    try { fs.appendFileSync(env.logPath, text, 'utf8') } catch { /* best effort: keep pip alive */ }
    if (onOutput) { try { onOutput(text) } catch { /* observer failure must not break pip */ } }
  }
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', append)
  child.stderr.on('data', append)

  let resolveDone
  const done = new Promise(resolve => { resolveDone = resolve })
  const finish = (value) => {
    if (finished) return
    finished = true
    resolveDone(value)
  }
  const timer = setTimeout(() => {
    timedOut = true
    append(`\n[pip-install] hard timeout after ${Math.round(maxWaitMs / 1000)} seconds; stopping pip\n`)
    try { child.kill() } catch { /* already gone */ }
  }, maxWaitMs)
  if (typeof timer.unref === 'function') timer.unref()

  child.on('error', error => {
    clearTimeout(timer)
    discardStagingDirectory(stagingDir)
    append(`\n[pip-install] process error: ${messageOf(error)}\n`)
    finish({ ok: false, exitCode: null, signal: null, timedOut, cancelled, spawnError: messageOf(error), tail, logPath: env.logPath })
  })
  child.on('close', (code, signal) => {
    clearTimeout(timer)
    const ok = code === 0 && !timedOut && !cancelled
    if (!ok) {
      discardStagingDirectory(stagingDir)
      finish({
        ok: false,
        exitCode: code,
        signal: signal || null,
        timedOut,
        cancelled,
        spawnError: null,
        tail,
        logPath: env.logPath,
      })
      return
    }
    try {
      commitStagedDirectory(env.overlayDir, stagingDir, backupDir)
    } catch (error) {
      discardStagingDirectory(stagingDir)
      const commitError = messageOf(error)
      append(`\n[pip-install] could not activate the staged install: ${commitError}\n`)
      finish({
        ok: false,
        exitCode: code,
        signal: signal || null,
        timedOut,
        cancelled,
        spawnError: null,
        commitError,
        tail,
        logPath: env.logPath,
      })
      return
    }
    finish({
      ok: true,
      exitCode: code,
      signal: signal || null,
      timedOut,
      cancelled,
      spawnError: null,
      tail,
      logPath: env.logPath,
    })
  })

  return {
    done,
    args,
    logPath: env.logPath,
    cancel() {
      if (cancelled || finished) return
      cancelled = true
      append('\n[pip-install] cancelled; stopping pip\n')
      try { child.kill() } catch { /* already gone */ }
    },
  }
}

/** After pip succeeds: pin versions in the manifest, sync the active copy, and verify imports there. */
export function finalizeInstall(env, packages, options = {}) {
  // Record the complete overlay snapshot, not only the requested packages:
  // pip may also add transitive dependencies or upgrade an existing package.
  const recorded = recordOverlayRequirements(env.manifestPath, listOverlayDistributions(env))
  const byName = new Map(recorded.map(entry => [normalizeName(entry.name), entry]))
  const pinned = []
  for (const name of packages) {
    const st = byName.get(normalizeName(name))
    if (st === undefined) {
      throw new Error(`pip reported success but ${name} was not found in the persistent overlay`)
    }
    pinned.push({ name: st.name, version: st.version })
  }
  syncActiveCopy(env)

  const modules = Array.isArray(options.modules) && options.modules.length > 0
    ? [...new Set(options.modules)]
    : null
  const verifyItems = modules === null
    ? pinned.map(item => ({ name: item.name, imports: getImportCandidates(item.name), discoverImports: true }))
    : pinned.map(item => ({ name: item.name }))
  const verified = queryPackages(env, verifyItems)
  const failed = []
  for (let i = 0; i < pinned.length; i++) {
    const st = verified[i] || {}
    if (st.version !== pinned[i].version || (modules === null && !st.importOk)) {
      failed.push(`${pinned[i].name}==${pinned[i].version}: runtime sees ${st.version ?? 'nothing'}${st.error ? ' (' + st.error + ')' : ''}`)
    }
  }
  if (modules !== null) {
    for (const check of verifyImports(env, modules)) {
      if (!check.ok) failed.push(`${check.module}: ${check.error || 'import failed'}`)
    }
  }
  if (failed.length > 0) {
    throw new Error('installed into the persistent overlay, but runtime verification failed: ' + failed.join('; '))
  }
  return { ok: true, installed: pinned, recorded: recorded.length }
}
