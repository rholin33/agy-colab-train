# agy-colab-train

极简单账号 Google Colab GPU 训练 MCP 插件（零第三方依赖），面向 **Antigravity** 及标准 MCP 客户端，只保留远程模型训练、微调、评估与产物拉取所需的最小核心能力，并针对代理兼容、断流续接、Token 自愈与防实例泄漏做了工程加固。

---

## ✨ 具备的功能

### 1. 算力探测与实例生命周期管理
- **可用 GPU 规格探测（`colab_specs`）**：查询当前 Google 账号有资格申请的算力类型（`gpu_t4`、`gpu_t4_highmem`、`gpu_l4`、`gpu_a100`、`gpu_h100`、`cpu` 及 TPU 资格状态）。
- **创建与安全复用保留实例（`colab_ensure_runtime`）**：申请指定规格 GPU 运行时并在 25 分钟 TTL 内自动复用。复用前强制检查：
  1. **规格一致性**：请求 `gpu_a100` 时不会误用先前缓存的 `gpu_t4` / `cpu` 实例；
  2. **远端存活探测**：通过 `get_runtime` 确认远端未提前回收，若已失效则自动清理状态并重建。
- **实例巡检与销毁（`colab_list` / `colab_delete`）**：列出账号下全部远端活跃 runtime 与本地缓存状态；支持一键销毁指定实例或当前保留实例，防止后台持续扣减计算单元。

### 2. 远程执行与长训练支持
- **本地训练与诊断脚本一键提交（`colab_run_script`）**：
  - 读取本地 `.py` 文件（包括诊断脚本、冒烟测试与正式训练脚本）提交至 Colab 执行，脚本始终保留在本地；
  - 默认 `keep: false`，在 `try/finally` 中确保无论成功或报错/超时都会销毁临时 `session` 与 `runtime`，杜绝僵尸实例；传入 `keep: true` 可保留容器与 `/content` 文件，便于分步上传、执行与下载；
  - 支持通过 `env` 参数（如 `{"EPOCHS": "10", "LR": "1e-4"}`）安全注入远端 `os.environ`（自动插入在 shebang、编码注释、模块 docstring 及 `from __future__ import` 语句之后），无需反复修改训练脚本源码。
- **600 秒断流自动续接（`executionId` Reattach）**：
  - Colab 官方 MCP 单次 `execute_code` 超时上限约 600 秒；遇到超时、502/503/504 或网络瞬断时，服务端会复用**同一个 `executionId`**（也可显式传入 `executionId`）自动重新挂载并继续等待输出（`maxReattach` 默认 `6`，上限 `36`）。

### 3. 数据集、代码与模型产物传输（本地 & Google Drive 直连同步）
- **流式分块上传（`colab_upload`）**：将本地脚本、配置或数据集上传至容器 `/content/<remotePath>`，自动创建远端父目录；超过 `4 MiB` 自动按 `4 MiB` 切片逐块流式读取上传（不将整文件载入内存），单块遇瞬断自动重试最多 3 次。
- **流式原子落盘下载（`colab_download`）**：从 `/content/<remotePath>` 拉取 checkpoint（`.pt` / `.safetensors`）、训练日志或评估结果；优先走 `/files/` 流式写入 `.part` 临时文件后原子重命名，失败自动回退 `/api/contents` 通道。
- **Google Drive 直连同步（`colab_run_script` 内置 `drivePull` / `drivePush` / `saveScriptToDrive`）**：
  - 无需交互式 `google.colab.drive.mount()`，通过纯 Python 标准库实现的 [tools/colab_drive_helper.py](tools/colab_drive_helper.py) 在隔离命名空间中直接调用 Google Drive REST API v3（支持 `X-Goog-User-Project` 配额项目、8 MiB 分块断点续传 `HTTP 308` 与瞬断重试）；
  - `saveScriptToDrive`：在执行前将提交的本地 `.py` 脚本原样归档到 Google Drive；
  - `drivePull`：执行前从 Drive 递归拉取数据集/预训练权重到 Colab 运行时（自动跳过 Google Docs 等原生文档，单文件拉取原生文档会直接拒绝）；
  - `drivePush`：执行后刷新 OAuth Token 并递归推送 checkpoint/日志回 Drive（同名文件原地 `PATCH` 覆盖，支持 0 字节文件）；即使用户脚本执行报错，仍会以 `allowMissing: true` 尽力回传已有 checkpoint 后再销毁实例，同时保留 `ok: false`；
  - **安全隔离**：Token 仅在内存中通过隔离命名空间使用并在 `finally` 中清除引用，不落盘、不打印、不注入训练脚本的 `os.environ`。

### 4. 底层运行保障与 Antigravity 集成
- **全自动鉴权与故障自愈**：通过本地 `gcloud` ADC 刷新 OAuth Token（内存缓存 45 分钟）；遇 `HTTP 401` 自动清缓存重新鉴权，遇 MCP 会话（`mcp-session-id`）过期自动重新 `initialize` 并重试请求。
- **零依赖兼容 Node 20+ 系统代理**：内置基于 `node:http` / `node:https` / `node:tls` 的 HTTP `CONNECT` 隧道，自动读取环境变量代理（`HTTPS_PROXY` / `HTTP_PROXY`）及 Windows 注册表系统代理，并自动绕过 `localhost`、`127.0.0.1` 与 `NO_PROXY`。
- **高可靠 stdio 与状态持久化**：`stdin` 按字节缓冲按行 UTF-8 解码（避免中文跨分包乱码），通过 Promise 队列串行执行防止并发写竞态，状态文件 `state.json` 采用临时文件原子重命名落盘。
- **零日常上下文占用**：仅提供按需加载的训练技能 [skills/colab-train/SKILL.md](skills/colab-train/SKILL.md)，不安装常驻全局 `rules/AGENTS.md`。

---

## 🛠️ 暴露的 7 个 MCP 工具

| 工具名 | 关键参数 | 作用 |
| :--- | :--- | :--- |
| `colab_specs` | — | 列出账号可用 GPU/CPU/TPU 规格与资格 |
| `colab_ensure_runtime` | `spec` | 创建或复用同规格且存活的保留运行时 |
| `colab_run_script` | `path`, `spec`, `keep`, `runtime`, `env`, `executionId`, `maxReattach`, `drivePull`, `drivePush`, `saveScriptToDrive` | 提交本地 `.py` 脚本到 Colab 执行（支持 `os.environ` 注入、Drive 读写同步与脚本归档、断流续接与 `try/finally` 清理） |
| `colab_upload` | `localPath`, `remotePath`, `runtime` | 流式分块上传本地文件到 `/content/<remotePath>` |
| `colab_download` | `remotePath`, `localPath`, `runtime` | 流式下载 `/content/<remotePath>` 产物到本地 |
| `colab_list` | — | 查看远端运行中的 runtime 与本地缓存状态 |
| `colab_delete` | `runtime` | 销毁指定 runtime（省略时销毁当前保留实例） |

---

## ✂️ 刻意不包含的内容

为了保持最小体积与高可靠性，本仓库刻意**剔除**了原版中的非训练模块：
- 不包含 Blender 3D 渲染农场调度器与冒烟脚本；
- 不包含 AI 视频 / 音乐 / TTS / ASR 等媒体 Notebook（`cells/`、`notebooks/`）；
- 不包含内联代码执行工具（统一通过本地 `.py` + `colab_run_script` 执行，脚本保留在本地）；
- 不使用交互式 `google.colab.drive.mount()`：无头 MCP 运行时没有 Colab Web UI 来完成交互式 OAuth 传播，`drive.mount()` 会挂起或失败；取而代之的是通过 `colab_run_script` 的 `drivePull` / `drivePush` / `saveScriptToDrive` 直接走 Google Drive REST API v3；
- 不包含多账号独立 MCP 进程注册脚本；
- 不包含浏览器 CDP 自动化脚本或常驻上下文规则。

---

## 📁 目录结构

```text
agy-colab-train/
├── plugin.json                     # Antigravity 插件清单
├── mcp_config.example.json         # 单账号 MCP 配置模板
├── install.ps1                     # Windows 一键安装脚本
├── skills/
│   └── colab-train/
│       └── SKILL.md                # 按需加载的 Colab 训练工作流技能
├── tools/
│   ├── colab_client.mjs            # 零依赖 MCP JSON-RPC + 代理隧道 + 流式文件传输层
│   ├── colab_drive_helper.py       # 纯标准库 Google Drive v3 递归同步与断点续传辅助脚本
│   └── colab-mcp-server.mjs        # stdio MCP 服务端（7 工具）
└── tests/
    └── colab_mcp.test.mjs          # 基于本地 Mock 服务的离线自动化测试
```

---

## 🚀 授权、安装与使用

### 1. 前置准备（Google Cloud 一次性授权）
确保本机已安装 **Node.js 18+**（推荐 20+）与 **Google Cloud SDK (`gcloud`)**。由于 Google 会拦截 `gcloud` 默认客户端请求敏感的 `drive` 权限，需要先在自己的 GCP 项目中创建一个桌面端 OAuth 客户端并添加测试用户，再完成 ADC 授权：

1. 创建项目并启用 API（`colaboratory` / `drive` / `cloudresourcemanager`）：

```powershell
gcloud projects create <YOUR_PROJECT_ID> --name="colab-train"
gcloud services enable colaboratory.googleapis.com drive.googleapis.com cloudresourcemanager.googleapis.com --project=<YOUR_PROJECT_ID>
gcloud projects add-iam-policy-binding <YOUR_PROJECT_ID> `
  --member="user:<YOUR_EMAIL>" --role="roles/serviceusage.serviceUsageConsumer"
```

2. 在 [Google Auth Platform](https://console.cloud.google.com/auth/overview) 中配置该项目的 OAuth 同意屏幕（受众群体选 **External**，并在 **Test users** 中添加你自己的 `<YOUR_EMAIL>`），随后在 **Clients → Create client** 选择 **Desktop app**（若用于 Agent / MCP 调用，可勾选 *Use this client for an AI-powered agent*）并下载 `client_secret.json`；
3. 使用 `--client-id-file` 完成本地 ADC 登录并绑定配额项目：

```powershell
gcloud auth application-default login --launch-browser `
  --client-id-file="<PATH_TO_client_secret.json>" `
  --scopes="https://www.googleapis.com/auth/colaboratory,https://www.googleapis.com/auth/cloud-platform,https://www.googleapis.com/auth/drive,openid,https://www.googleapis.com/auth/userinfo.email"

gcloud auth application-default set-quota-project <YOUR_PROJECT_ID>
```

> 若仅需运行训练而不使用 Google Drive 同步，可省略 `--client-id-file` 与 `drive` scope。

### 2. 安装到 Antigravity（Windows）

```powershell
git clone https://gitlab.com/jorgescanlon7/agy-colab-train.git
cd agy-colab-train
.\install.ps1 -ProjectId <YOUR_PROJECT_ID>
```

安装脚本会将插件安装到 `%USERPROFILE%\.gemini\config\plugins\colab-train` 并生成 `mcp_config.json`（默认跳过已有配置，传入 `-Force` 可重生成）。完成后重启 Antigravity 或重载插件即可使用。

### 3. 典型训练流程

1. 调用 `colab_specs` 确认可用 GPU（如 `gpu_t4` / `gpu_l4` / `gpu_a100`）；
2. 调用 `colab_ensure_runtime({ spec: "gpu_t4" })` 申请保留实例；
3. 调用 `colab_upload` 上传本地训练脚本与数据集到 `/content/train/`（或直接在 `colab_run_script` 中通过 `drivePull` 从 Google Drive 拉取数据集）；
4. 调用 `colab_run_script({ path: "./train.py", keep: true, env: { EPOCHS: "10" }, maxReattach: 12, saveScriptToDrive: "colab-train/runs/exp1/train.py", drivePull: [{ drivePath: "datasets/exp1", remotePath: "data" }], drivePush: [{ remotePath: "runs", drivePath: "colab-train/runs/exp1/out" }] })` 启动训练；
5. 若未配置 `drivePush`，可调用 `colab_download` 将 `/content/runs/best.pt` 等产物拉回本地；
6. 调用 `colab_delete` 释放实例，再调用 `colab_list` 确认零残留（若仅使用 Drive 同步且 `keep: false`，会在执行与 `drivePush` 后自动销毁实例）。

### 4. 运行离线测试

```powershell
node --test tests/colab_mcp.test.mjs
python -m py_compile tools/colab_drive_helper.py
```

---

## 📄 致谢与许可

本项目基于 [holoiallo/agy-colab-plugin](https://github.com/holoiallo/agy-colab-plugin)（MIT License）精简重构而来，采用 [MIT License](LICENSE) 开源。
