# dsh-python-deps

一个给 **DeepSeek Harness（DSH）自带 Python 运行时**补充第三方依赖的 Host-only 插件。

当 DSH 的 Python 报 `ModuleNotFoundError` 时，插件会暂停本轮并弹出阻塞问题，让你明确选择：

- **装到 DSH 全局环境**：由插件把包安装到持久 overlay，同步到 DSH runtime 自己的 `site-packages`，供所有项目、所有会话使用。
- **让 DS 在当前项目里 pip install**：插件只返回授权与限制说明，由 DS 在当前 workspace 内创建/使用 `.venv` 或 `pip --target`；不修改 DSH 的 Python。

插件不会在用户回答之前运行 `pip`。

## 功能

- 注册 `python_deps_ask`：缺依赖时弹出二选一确认框，只有用户明确选择“装到 DSH 全局环境”才启动全局安装。
- 注册 `python_deps_status`：查看解释器、overlay、活跃副本、`.pth`、固定版本清单以及包能否导入。
- **分阶段安装**：全局安装先在持久 overlay 的私有副本上运行 pip；只有 pip 成功退出才替换正式 overlay。失败、取消或超时不会改动正式 overlay。
- **实时输出**：pip 输出会增量写入后台 job（有 jobs 服务时）和 `pip-install.log`。
- **完整记录实际安装结果**：成功后扫描持久 overlay 中的全部发行版，把包括间接依赖和升级项在内的 `name==version` 快照写入 `requirements.txt`，并验证运行时版本及原先缺失模块的导入。
- **加载时恢复活跃副本**：插件加载时把持久 overlay 刷新到 runtime 内的活跃副本并写入 `.pth`。这只恢复已有文件，**不会自动联网重装**缺失的包，也不会自动把旧 Python 小版本的二进制包迁移到新版本。

## 兼容性与前提

- 实际验证环境：**Windows x64、DSH `0.3.0-rc.3`、DSH 自带 Python 3.12、Node.js 24**。
- 包声明的 DSH 兼容范围为 `^0.3.0-rc.3`，即 `0.3.x`；DSH 升级到 `0.4` 前需要重新验证并更新 `engines.dsh`。
- 代码包含非 Windows 的路径分支，但尚未在 Linux/macOS 上实测，公开使用前请视为**未验证**。
- 要求 DSH 自带 Python 提供 `pip`（`python -m pip`），并能够访问 PyPI 或你配置的索引源。
- 默认 DSH profile 带后台任务服务与控制器，此时全局安装以 job 运行，模型随后用 `job_output` 等待。若 profile **没有** jobs 服务，插件会同步等待 pip；若只有 jobs 服务却没有后台任务控制器，启动 job 会失败并返回错误，不会回退到同步安装。

## 安装

插件是一个 npm bundle。安装或更新后，请新开一个会话，让工具定义进入新会话。

### 从 npm 安装

包发布到 npm 后：

```sh
dsh plugin --profile <你的profile> add dsh-python-deps
```

也可以用 `--dump-config` 检查组合结果：

```sh
dsh --profile <你的profile> --dump-config
```

### 从本地源码安装

在包含本目录的父目录执行（把路径换成实际位置）：

```sh
dsh plugin --profile <你的profile> add ./dsh-python-deps
```

插件目前是纯 ESM JavaScript，不需要构建步骤，也没有运行时 npm 依赖。`@deepseek-ai/dsh-tools` 由插件在运行时从当前 DSH 安装位置解析，而不是打包一份副本。

卸载 bundle 不会删除已写入的 overlay、`requirements.txt`、`.pth` 或 runtime 活跃副本；需要时请自行备份并清理。

## 使用方式

典型流程：

```text
DSH Python 报 ModuleNotFoundError: No module named 'cryptography'
  → DS 调用 python_deps_ask(modules: ["cryptography"])
  → 弹出确认框，显示 import 名、pip 包名和安装位置
  → 用户选择“装到 DSH 全局环境”
  → 宿主进程启动 pip 后台任务，输出进入 job 和 pip-install.log
  → DS 用 job_output 等待任务完成
  → 验证成功后，DS 重新运行原来的 Python 命令
```

如果 DS 没有自动调用，可以直接让它使用 `python_deps_ask` 询问你；也可先让它调用 `python_deps_status` 检查环境。普通用户不需要手动运行 pip。

### 确认框里显示什么

确认框会显示：

- 缺失的 import 名；
- 将传给 pip 的发行版名；
- DS 提供的简短场景说明（压缩为单行，最多 500 字符）；
- 如果显式传入 `index_url`，会显示使用的索引源；`http://` 会明确标出是未加密连接。

如果用户跳过、中止会话、关闭确认框、未选择固定选项，或同时选中两个选项，插件不会自动安装。用户在自定义回答中写了文字时，工具只把文字转交给 DS，并提示意思不明确时先确认，不自动安装。

`python_deps_ask` 的结果是给模型看的说明文本。选择“项目内”后，模型获得的是**在当前 workspace 内安装的许可**，不是插件代为安装；之后是否真的运行项目内 pip 由模型按该许可处理。

## 全局安装细节

### pip 调用

全局安装由 DSH Host 进程直接 `spawn` DSH 自带 Python，参数通过 `argv` 数组传递，不经过 shell。调用形式为：

```text
<python> -m pip install --target <overlay 的私有暂存副本> --upgrade \
  --only-binary=:all: --disable-pip-version-check --no-input \
  --progress-bar off --timeout 15 --retries 1 <packages...>
```

- 只接受不带版本说明符的发行版名；包名由插件校验后传给 pip，版本固定是安装后自动记录的。
- 只允许 wheel（`--only-binary=:all:`）；没有 wheel 的包会失败，不会在本地编译。
- 单次 pip 有 300 秒硬超时；`--timeout 15 --retries 1` 是 pip 自身的网络超时/重试。
- 若传入 `index_url`，会追加 `--index-url <URL>`。插件只接受 `http://` 或 `https://`，并拒绝在 URL 中嵌入用户名或密码；HTTP 索引会在确认框中警告。凭据应通过 pip 配置文件或环境变量提供，不要写进 URL。
- `PIP_INDEX_URL`、pip 配置文件、代理等环境仍由 pip 正常继承，因此实际使用的索引源可能还受宿主环境和 pip 配置影响。日志头部的索引 URL 会去掉凭据、查询串和片段，但 pip 自身输出可能包含路径或 URL；日志位于本机用户目录，请按敏感日志管理。

### 成功后的步骤

1. pip 在持久 overlay 的私有临时副本上运行；实时输出追加到 `pip-install.log` 并发送到 job。
2. 仅当 pip 以退出码 0 结束，且没有超时或取消时，才用暂存副本替换正式持久 overlay。替换失败会尝试恢复旧副本；旧副本若已无法原子恢复，错误信息会给出备份路径。
3. 扫描替换后的整个持久 overlay，把其中可读取元数据的所有发行版名称与实际版本写入 `requirements.txt`。这会记录 pip 安装或升级的间接依赖，也会纳入 overlay 中已有的包；清单里其他与本次 overlay 无关的旧行会被保留，插件不会自动卸载或删除它们。
4. 先把活跃副本完整复制到暂存目录，再替换 runtime 内的活跃副本，最后写入 `.pth`。
5. 检查运行时能找到所请求发行版的对应版本，并逐个 `import` 原先缺失的模块。若版本或导入验证失败，任务报告失败，不会声称成功。

安装到 overlay 的包只适合补充 DSH runtime **没有**的同名包。runtime 自己的 `site-packages` 在导入顺序上先于 `.pth` 挂载的活跃副本；如果 runtime 已自带同名包，以 runtime 的版本为准。

### 失败、取消与超时

- pip 非零退出、启动失败、超时或被 `job_kill` 取消时，暂存的 overlay 会被丢弃（尽力清理），正式 overlay 不变。
- 暂存副本、替换时的备份副本和 runtime 活跃副本的暂存目录都是隐藏的同级临时目录；进程被强杀时可能遗留，不会作为 Python 包路径挂载。
- 如果 pip 已成功替换正式 overlay，但随后的记录、同步或导入验证失败，任务仍会报告失败；此时 overlay 已包含 pip 的实际安装结果，记录阶段若已成功，`requirements.txt` 也已更新。可用 `python_deps_status` 查看运行时差异或清单缺失。

## 状态检查

`python_deps_status` 无参数，返回：

- DSH 自带 Python 的路径、版本和 `cpXY` 标签；
- 持久 overlay、runtime 活跃副本、`.pth`、`requirements.txt`、日志路径；
- 每个固定版本条目是否版本匹配、能否导入；
- 插件启动时的同步错误（如果有）。

它**不会运行 pip，也不会主动修改 overlay、活跃副本或 `.pth`**。但它的“能否导入”检查会真正执行 Python 的 `importlib.import_module`，因此会运行已安装包的顶层代码；`python_deps_ask` 在安装后的验证阶段也会导入新装的包和原先缺失的模块。请把导入探测当作执行第三方代码，而不是纯粹的元数据读取；只安装你信任的包。

导入名优先使用内置映射（例如 `PIL → Pillow`、`fitz → pymupdf`、`yaml → PyYAML`、`cv2 → opencv-python`、`sklearn → scikit-learn`）。映射未命中时，插件会从安装后的发行版元数据（`top_level.txt`，否则从 `RECORD`）尝试发现顶层模块。自动发现仍是尽力而为：最终安装验证会优先直接导入 `modules` 参数给出的真实 import 名。

## 路径与数据布局

`$DSH_HOME` 默认是 `~/.dsh`。插件读取 runtime 的 `runtime.json` 或在必要时询问解释器版本，用 `主版本.次版本` 推导 `cpXY` 标签（例如 Python 3.12 → `cp312`）。Windows 上验证过的布局：

```text
$DSH_HOME/
  python-tools/
    requirements.txt              # 成功安装后的 overlay 全量版本快照
    pip-install.log               # 最近一次 pip 运行的输出
    overlays/
      cp312/                      # 持久 overlay（权威副本）
      .cp312.staging-<uuid>/      # 安装或同步时的临时副本
      .cp312.backup-<uuid>/       # 替换时的短暂备份
  dsh-runtimes/
    dsh-primary-runtime/
      runtime.json
      dependencies/python/
        python.exe
        Lib/site-packages/
          dsh-local-overlays/
            cp312/                # runtime 活跃副本（派生，可重建）
          dsh-local-overlay.pth   # 指向活跃副本
```

- **持久 overlay 是源，活跃副本是派生状态。** 插件加载时会在同一 Python 版本下用持久 overlay 刷新活跃副本；但不会下载新包，也不会从清单自动重建一个缺失/为空的持久 overlay。
- DSH 换了 Python 小版本会使用新的 `cpXY` 目录和新的空 overlay；之前小版本的编译包不会复用，需要重新安装。旧的 `requirements.txt` 仍保留历史快照，但插件没有“一键按清单重装”命令，请通过缺依赖时的全局安装流程重新安装所需包。
- 升级或切换 DSH runtime 后，如果宿主进程没有重启，插件可能仍缓存旧的 runtime 路径；请重新加载插件或重启 DSH。若只是加载时刷新活跃副本因文件被占用等临时原因失败，`python_deps_status` 会报告，下一次全局安装会再次尝试同步。
- 清单只支持 `name==version` 固定行；不支持 extras、直接 URL、环境标记或未固定的范围。插件写入时采用 PEP 503 风格规范化名称去重；overlay 中同一发行版存在多个不同版本元数据时，安装后处理会报错并要求先修复 overlay。

## 安全边界与已知限制

- 插件运行在 DSH Host，拥有当前用户权限，会读写持久工具目录及 DSH runtime 的 `site-packages`。请只安装你信任的包和索引源。
- **安装第三方 wheel 或导入已安装包都会执行第三方代码。** pip 在宿主进程外运行，但不受 DSH 文件/网络沙箱约束；导入验证也直接使用自带 Python 执行包代码。DSH 的模型工具沙箱并不限制这些操作。
- 只有你明确选择全局安装才会启动全局 pip。选择项目内只产生许可说明；由模型按 DSH 的工具策略在 workspace 内执行。
- 阻塞确认依赖 DSH 的 `userQuestions`。它适用于可交互的普通主会话；显式子代理调用会被 DSH 拒绝（`DELEGATED_CALLER`），无交互环境也可能失败。失败时工具返回错误文本，不会自动安装。
- 弹窗没有默认超时动作；用户不回答时会一直等待，直到回答或会话/工具调用中止。
- **没有跨进程文件锁。** 同一个插件实例内会阻止并发全局安装，但两个 DSH 进程（不同 profile/桌面窗口）或外部命令同时写同一个 `$DSH_HOME/python-tools` 仍可能互相覆盖。请确保同一时间只有一个安装或同步操作在写该目录。
- 若正在运行的 Python 进程锁定了活跃副本中的文件，Windows 上替换活跃副本可能失败。旧副本应保持不变；关闭占用进程后重试或重启 DSH。
- DSH `ctx.jobs` 是进程内服务：DSH 退出会取消并等待 job 结束；任务不会在重启后续跑。持久 overlay 的替换只在 pip 成功结束后发生，因此未完成的 pip 不会把半成品放进正式 overlay。

## 开发与测试

要求 Node.js 24。测试不需要先安装 npm 依赖。

```sh
npm run check
npm test
npm pack --dry-run
```

当前自动测试覆盖：模块名到发行版的映射与输入校验、索引 URL 校验和日志脱敏、确认框内容（索引、上下文截断、路径）、清单解析/合并、overlay 全量快照、暂存目录的复制/替换/丢弃、活跃副本同步。自动测试不启动真实 pip、不导入第三方包，也不连接正在运行的 DSH。发布或修改后请在真实 DSH 上补做一次隔离环境回归（缺依赖 → 确认框 → 安装 → 验证 → 新会话可用）。

### 文件

- `index.js` — Cordis Host 入口、两个工具定义、确认框、后台 job/同步回退。
- `lib/core.js` — 路径解析、清单快照、状态查询、索引校验、暂存目录、pip 子进程、同步与验证。
- `test/core.test.mjs` — Node 内置测试运行器的单元测试。
- `cordis.patch.yml` — DSH bundle 插入的 Host 插件行。
- `locale/{zh,en}.json`、`icon.svg` — Plugins 页面元数据与图标。
- `.github/workflows/ci.yml` — CI：语法检查、单元测试、npm 打包内容检查。

## 许可证

[MIT](LICENSE) © 2026 dsh-python-deps contributors
