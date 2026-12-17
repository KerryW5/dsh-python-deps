/**
 * Host entry point for dsh-python-deps.
 *
 * - On load, syncs the persistent overlay in ~/.dsh/python-tools into the DSH
 *   runtime's own site-packages active copy (the only location a sandboxed DSH
 *   Python can read) and writes dsh-local-overlay.pth to point there.
 * - python_deps_status is a read-only environment check.
 * - python_deps_ask is called by the model after a ModuleNotFoundError. It
 *   blocks on a user question with two destinations: DSH's global Python
 *   (handled here, host-side) or a project-local pip install performed by the
 *   model. Selecting global installs into the persistent overlay through pip
 *   in the host process, streams output into a background job, records pinned
 *   versions, syncs the runtime active copy and verifies the imports.
 */
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  DEFAULT_MAX_WAIT_MS,
  OUTPUT_LIMIT_BYTES,
  buildDependencyQuestion,
  finalizeInstall,
  formatStatus,
  getStatus,
  interpretUserAnswer,
  messageOf,
  resolveEnvironment,
  resolveRequestedPackages,
  startPipInstall,
  syncActiveCopy,
  validateIndexUrl,
} from './lib/core.js'

export const name = 'python-deps'
export const inject = ['tools', 'userQuestions']

let defineToolPromise = null

/**
 * A linked local bundle does not sit under DSH's installation node_modules, so
 * the bare '@deepseek-ai/dsh-tools' import only resolves for published bundles.
 * Resolve the shipped module from the running installation instead.
 */
function loadDefineTool() {
  if (defineToolPromise !== null) return defineToolPromise
  defineToolPromise = (async () => {
    try {
      const mod = await import('@deepseek-ai/dsh-tools')
      if (typeof mod.defineTool === 'function') return mod.defineTool
    } catch { /* fall through to the installation path */ }
    const candidates = []
    if (process.env.DSH_INSTALL_DIR) {
      candidates.push(path.resolve(process.env.DSH_INSTALL_DIR, '..', 'dsh-tools', 'lib', 'index.js'))
    }
    if (process.resourcesPath) {
      candidates.push(path.join(process.resourcesPath, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-tools', 'lib', 'index.js'))
    }
    const errors = []
    for (const candidate of candidates) {
      try {
        const mod = await import(pathToFileURL(candidate).href)
        if (typeof mod.defineTool === 'function') return mod.defineTool
      } catch (error) {
        errors.push(`${candidate}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    throw new Error('The python-deps plugin could not load @deepseek-ai/dsh-tools from the DSH installation' + (errors.length > 0 ? `: ${errors.join(' | ')}` : ''))
  })()
  return defineToolPromise
}

const OUTPUT = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: value }],
}

function errorText(prefix, error) {
  return `Error: ${prefix}: ${messageOf(error)}`
}

function outcomeDetail(outcome, maxWaitMs) {
  if (outcome.timedOut) {
    return `pip did not finish within ${Math.round(maxWaitMs / 1000)} seconds and was stopped. Log: ${outcome.logPath}`
  }
  if (outcome.cancelled) {
    return `pip install was cancelled. Log: ${outcome.logPath}`
  }
  if (outcome.spawnError) {
    return `could not start pip: ${outcome.spawnError} Log: ${outcome.logPath}`
  }
  if (outcome.commitError) {
    return `pip finished, but the staged overlay could not be activated: ${outcome.commitError} Log: ${outcome.logPath}`
  }
  const tail = String(outcome.tail || '').trim()
  const shortTail = tail.length > 1200 ? tail.slice(-1200) : tail
  return `pip install failed (exit ${outcome.exitCode ?? outcome.signal ?? 'unknown'}). Log: ${outcome.logPath}` + (shortTail ? `\nLast output:\n${shortTail}` : '')
}

export async function apply(ctx) {
  const defineTool = await loadDefineTool()
  let envCache = null
  let envNeedsSync = true
  let startupError = ''
  let installInProgress = false

  try {
    envCache = resolveEnvironment()
    syncActiveCopy(envCache)
    envNeedsSync = false
  } catch (error) {
    startupError = messageOf(error)
    envNeedsSync = true
  }

  function currentEnv({ sync = true } = {}) {
    if (envCache === null) {
      envCache = resolveEnvironment()
      envNeedsSync = true
    }
    if (sync && envNeedsSync) {
      try {
        syncActiveCopy(envCache)
        envNeedsSync = false
        startupError = ''
      } catch (error) {
        startupError = messageOf(error)
        throw error
      }
    }
    return envCache
  }

  async function runGlobalInstall(env, packages, modules, indexUrl, exec) {
    if (installInProgress) {
      return 'Error: another Python dependency install is already running. Wait for it to settle (or cancel its job) before starting another install.'
    }
    installInProgress = true
    let released = false
    const release = () => {
      if (!released) {
        released = true
        installInProgress = false
      }
    }

    const jobs = typeof ctx.get === 'function' ? ctx.get('jobs') : undefined
    if (jobs !== undefined) {
      let activeInstall = null
      let jobId = ''
      try {
        jobId = jobs.start({
          kind: 'python-deps-install',
          label: `pip install ${packages.join(' ')} into DSH Python`,
          ...(exec && exec.agent ? { owner: exec.agent.id } : {}),
          ...(exec && exec.callId ? { toolCall: { callId: exec.callId, rootCallId: exec.rootCallId || exec.callId } } : {}),
          outputLimitBytes: OUTPUT_LIMIT_BYTES,
          run: (job) => {
            activeInstall = startPipInstall(env, packages, {
              indexUrl,
              maxWaitMs: DEFAULT_MAX_WAIT_MS,
              onOutput: (text) => job.append(text),
            })
            const done = (async () => {
              try {
                const outcome = await activeInstall.done
                if (!outcome.ok) {
                  return {
                    status: outcome.cancelled ? 'killed' : 'failed',
                    detail: outcomeDetail(outcome, DEFAULT_MAX_WAIT_MS),
                  }
                }
                try {
                  const finalized = finalizeInstall(env, packages, { modules })
                  const list = finalized.installed.map(item => `${item.name}==${item.version}`).join(', ')
                  return {
                    status: 'completed',
                    detail: `Installed ${list} into DSH Python. Runtime active copy synced and imports verified. Retry the original Python command now.`,
                  }
                } catch (error) {
                  return {
                    status: 'failed',
                    detail: `pip finished, but recording/syncing/verification failed: ${messageOf(error)} Log: ${env.logPath}`,
                  }
                }
              } finally {
                release()
              }
            })()
            return {
              cancel: () => { if (activeInstall !== null) activeInstall.cancel() },
              done,
            }
          },
        })
      } catch (error) {
        release()
        return errorText('could not start the background pip job', error)
      }
      return [
        '用户选择：装到 DSH 全局环境。',
        `已启动后台任务 ${jobId}：pip install ${packages.join(' ')}（DSH Python；持久 overlay → runtime 活跃副本）。`,
        `请接着调用 job_output(job_id="${jobId}", wait=true, timeout_ms=30000) 查看增量输出并等待完成；成功后再重试那个报 ModuleNotFoundError 的 Python 命令。不要重复安装。`,
        `pip 日志：${env.logPath}`,
      ].join('\n')
    }

    // No jobs service: run in the foreground and wait for the result.
    try {
      const activeInstall = startPipInstall(env, packages, { indexUrl, maxWaitMs: DEFAULT_MAX_WAIT_MS })
      const outcome = await activeInstall.done
      if (!outcome.ok) {
        release()
        return `Error: ${outcomeDetail(outcome, DEFAULT_MAX_WAIT_MS)}`
      }
      try {
        const finalized = finalizeInstall(env, packages, { modules })
        const list = finalized.installed.map(item => `${item.name}==${item.version}`).join(', ')
        return `装到 DSH 全局环境成功：${list}。已写入 requirements.txt、同步 runtime 活跃副本并验证导入；现在可以重试原来的 Python 命令。日志：${env.logPath}`
      } catch (error) {
        return `Error: pip finished, but recording/syncing/verification failed: ${messageOf(error)} Log: ${env.logPath}`
      }
    } catch (error) {
      return errorText('global Python install failed to start', error)
    } finally {
      release()
    }
  }

  ctx.tools.register(defineTool({
    name: 'python_deps_status',
    description: 'Inspect the Python environment managed for DSH itself: the bundled interpreter, persistent overlay, runtime-local active copy, .pth mount, pinned requirements and whether each distribution is importable. Use it to diagnose a ModuleNotFoundError or check an install. It never runs pip or edits the overlay, but its import probe executes the installed packages\' import-time code.',
    parameters: {},
    output: OUTPUT,
    host: 'independent',
    isConcurrencySafe: () => false,
    async execute() {
      try {
        const env = currentEnv({ sync: false })
        const status = getStatus(env)
        return formatStatus(status, startupError)
      } catch (error) {
        return errorText('cannot read DSH Python dependency status', error)
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'python_deps_ask',
    description: 'Use this immediately when Python fails with ModuleNotFoundError for a package that is not part of the standard library. It pauses the turn by asking the user (blocking pop-up question) where to install it: "装到 DSH 全局环境" means the plugin installs into DSH\'s bundled Python (persistent overlay, runtime active copy, pinned manifest), available to all projects; "让 DS 在当前项目里 pip install" gives you permission to pip install only inside the current workspace (for example a project .venv or a --target directory), without touching DSH\'s Python. Never run pip install before the user answers. If the answer is the global option, the plugin starts a background pip job and returns its job id: call job_output(job_id, wait=true, timeout_ms=30000) until it settles, then retry the original Python command. If the answer is the project option, follow the instructions in the tool result. Pass the missing import name(s) from the traceback in modules; packages may be supplied when the pip distribution name differs from the import name. Optionally pass index_url only when the user explicitly requested an alternate PyPI index; the confirmation shows that URL before install.',
    parameters: {
      modules: {
        type: 'array',
        required: true,
        description: 'Missing Python import name(s) from the traceback, e.g. ["cryptography"] or ["fitz"]. Do not include quotes from the message.',
        items: { type: 'string' },
      },
      packages: {
        type: 'array',
        description: 'Optional pip distribution names, e.g. ["PyMuPDF"]. If omitted the plugin maps common import names (PIL→Pillow, yaml→PyYAML, fitz→pymupdf, docx→python-docx, bs4→beautifulsoup4, cv2→opencv-python, sklearn→scikit-learn).',
        items: { type: 'string' },
      },
      context: {
        type: 'string',
        description: 'Optional one-line context shown in the question, e.g. "pypdf AES decryption while reading a PDF". Keep it short.',
      },
      index_url: {
        type: 'string',
        description: 'Optional http(s) PyPI index URL passed to pip as --index-url. Only set this when the user explicitly asked for an alternate index; normally omit it to use the default pip index/config.',
      },
    },
    output: OUTPUT,
    host: 'independent',
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      try {
        const env = currentEnv()
        const { modules, packages } = resolveRequestedPackages(args.modules, args.packages)
        let indexUrl = null
        if (typeof args.index_url === 'string' && args.index_url.trim().length > 0) {
          indexUrl = validateIndexUrl(args.index_url.trim())
        }
        const question = buildDependencyQuestion({
          modules,
          packages,
          context: typeof args.context === 'string' ? args.context.trim() : '',
          indexUrl,
          toolsDir: env.toolsDir,
        })
        const answer = await ctx.userQuestions.ask({
          questions: [question],
          ...(exec && exec.agent ? { agent: exec.agent } : {}),
          ...(exec && exec.signal ? { signal: exec.signal } : {}),
        })
        const decision = interpretUserAnswer(answer)

        if (decision.kind === 'custom') {
          return [
            '用户没有选固定选项，而是输入了：',
            decision.text,
            '',
            '没有自动安装任何东西。按用户的回答处理；如果意思不明确，先向用户确认，不要启动安装。',
          ].join('\n')
        }
        if (decision.kind === 'skipped') {
          return '用户跳过了问题，没有选择安装位置。没有安装任何东西；请停下并向用户确认下一步。'
        }
        if (decision.kind === 'ambiguous') {
          return `用户答案同时包含了两个选项（${decision.selected.join(', ')}），没有自动安装。请先向用户确认要装到哪里。`
        }
        if (decision.kind === 'project') {
          return [
            '用户选择：让 DS 自己在当前项目里 pip install。',
            '你现在获得了运行 pip 的许可，但只允许在当前 workspace 内安装：优先创建/使用 workspace 内的 .venv，或用 pip --target 到 workspace 内的目录并设置 sys.path/PYTHONPATH。不要安装到 DSH runtime、系统 Python 或 ~/.dsh（沙箱也写不进去）。',
            '不要用 Out-String、Select-Object -Last 等会缓冲输出的管道包住 pip；把输出写到 workspace 日志，或使用 run_in_background: true 后用 job_output 看增量输出。',
            '完成后告诉用户装到了哪个解释器/路径，再用那个解释器重试。用户没有授权修改 DSH 全局环境。',
          ].join('\n')
        }
        return await runGlobalInstall(env, packages, modules, indexUrl, exec)
      } catch (error) {
        return errorText('python dependency prompt failed', error)
      }
    },
  }))
}
