---
name: colab-train
description: >-
  在 Google Colab（GPU T4/L4/G4/A100/H100、CPU、TPU v5e1/v6e1 及动态新规格）上运行模型训练、微调与评估的极简工作流。
---

# Colab GPU 训练工作流

调用任何懒加载的 `colab_train` MCP 工具前，先按工具路径读取 `<appDataDir>\mcp\<serverName>\<toolName>.json` 确认参数结构。

## 标准训练流程

1. **检查可用算力与残留实例**
   - 并行调用 `colab_specs` 和 `colab_list`（查看是否已有残留 runtime）。
   - `colab_specs` **实时**查询 Google Colab MCP，返回去重后的 `availableSpecs`、每项 `runtimeSpecs` 附带的标准化 `spec` 别名以及 `subscriptionTier`。内置覆盖 11 种规格：`gpu_t4`、`gpu_t4_highmem`、`gpu_l4`、`gpu_g4`、`gpu_a100`、`gpu_a100_highmem`、`gpu_h100`、`cpu`、`cpu_highmem`、`tpu_v5e1`、`tpu_v6e1`。
   - **实时性边界**：`colab_specs` 反映实时账号申请资格与订阅等级，Google 上游 Colab MCP API 不暴露集群实时库存数量或剩余 Compute Units（容量不足或配额耗尽会在 `create_runtime` 创建实例时由上游返回）。
   - MCP 服务端采用非阻塞并发派发，长训练期间仍可随时调用 `colab_list` / `colab_specs` / `colab_delete`。
2. **创建或复用运行时**
   - `colab_ensure_runtime` 与 `colab_run_script` 均支持上述 11 种内置规格，并支持针对实时 `list_runtime_specs` 的动态解析兜底，上游新增加速器/规格无需修改插件代码即可直接按 `colab_specs` 返回的别名使用。
   - **单次独立任务（默认 `keep: false`）**：直接调用 `colab_run_script`（不传 `runtime`），服务端会申请独立的临时 runtime 并在 `finally` 中自动销毁，**不会**读取或覆盖 `state.json` 中单独保留的实例；支持 `env` / `executionId` / `maxReattach`。
   - **多步交互任务（需 `colab_upload` / `colab_download`）**：先调用 `colab_ensure_runtime({ spec, replaceExisting })`（`replaceExisting` 默认 `true`，切换规格时会自动删除旧缓存实例以防孤儿计费），再配合 `keep: true` 或显式 `runtime` 调用 `colab_run_script`（显式传入 `runtime` 不会自动删除）。
3. **准备训练数据与脚本**
   - **本地文件**：调用 `colab_upload({ localPath, remotePath })` 上传训练脚本、配置与数据集（路径相对 `/content/`，超过 4 MiB 自动分块流式上传并在瞬断后从头幂等重试）。
   - **Google Drive 直连**：在 `colab_run_script` 中传 `drivePull: [{ drivePath, remotePath }]`（执行前递归拉取；流式写入 `.part` 临时文件后会在原子重命名前执行截断流检测，校验未压缩 `Content-Length` / 响应完整性并清理失败临时文件后重试）和 `saveScriptToDrive`（执行前归档本地 `.py` 脚本）。**不要**在训练脚本里调用 `google.colab.drive.mount()`（无头运行会挂起）。
   - **海量小文件建议**：若数据集包含数千个以上小文件，建议先打包为 `.tar` / `.zip` 再经 Drive 同步至 Colab 后本地解压，避免逐文件 API 开销与 HTTP 429 限流。
   - **安全提示**：Drive 同步时 Token 通过 `/api/contents/` 写入临时文件，在发起网络请求前立即覆写全零并删除，不进 `execute_code`/IPython 历史与 `os.environ`；但仍应避免在 `keep: true` 容器执行 Drive 同步期间运行不可信代码。
4. **启动训练（支持断流续接与 Drive 产物回传）**
   - 所有远程执行统一调用 `colab_run_script({ path, keep, maxReattach: 12, executionId, env, drivePull, drivePush, saveScriptToDrive })`（含短诊断脚本与正式训练脚本）。
   - 传入 `drivePush: [{ remotePath, drivePath }]` 时，服务端会在脚本完成后刷新 OAuth Token，并通过批量目录列举、4 线程并发及完整 HTTP 308 偏移量查询续传（8 MiB 分块）递归推送产物回 Drive（即使用户脚本报错也会尽力以 `allowMissing: true` 回传已有 checkpoint 再清理实例，同时保留 `ok: false`）。
   - Colab 单次 `execute_code` 上限约 600 秒；遇到超时或瞬断时，服务端会复用同一个 `executionId` 自动续接。更长时间训练请在脚本内定期把 checkpoint 写盘或同步外部存储，并配合多段轮询/恢复。
5. **拉回产物**
   - 若未使用 `drivePush` 回传到 Drive，训练完成后调用 `colab_download({ remotePath, localPath })` 将权重、日志或指标拉回本地；优先通过 `/files/` 流式写入 `.part` 临时文件，并在原子重命名前执行截断流检测（校验未压缩 `Content-Length` 与响应完成状态，异常时清理 `.part` 临时文件并报错），失败时自动回退 `/api/contents`（同样校验响应完成状态）。
6. **强制清理与零残留核查**
   - 使用 `keep: true` 或显式 `runtime` 完成后**务必**调用 `colab_delete` 释放 runtime，再调用 `colab_list` 确认账号下无残留占额实例。

## 常见鉴权提示

- **OAuth `Testing` 7 天过期（`invalid_grant`）**：若使用 External + `Testing` 状态的自建 OAuth 客户端，Google 每 **7 天** 会使 Refresh Token 过期。遇到 `invalid_grant` 时，提示用户重新执行 `gcloud auth application-default login --launch-browser --client-id-file=... --scopes=...` 与 `gcloud auth application-default set-quota-project <PROJECT_ID>`（长期免重登需发布应用或使用 Workspace `Internal` 客户端）。
