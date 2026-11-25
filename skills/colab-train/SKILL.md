---
name: colab-train
description: >-
  在 Google Colab GPU（T4 / L4 / A100 / H100）上运行模型训练、微调与评估的极简工作流。
---

# Colab GPU 训练工作流

调用任何懒加载的 `colab_train` MCP 工具前，先按工具路径读取 `<appDataDir>\mcp\<serverName>\<toolName>.json` 确认参数结构。

## 标准训练流程

1. **检查可用算力与残留实例**
   - 并行调用 `colab_specs`（确认 T4/L4/A100/H100 配额）和 `colab_list`（查看是否已有残留 runtime）。
2. **创建或复用运行时**
   - 短小单次脚本或诊断/冒烟脚本直接调用 `colab_run_script`（默认 `keep: false` 自动销毁，支持传入 `env` / `executionId` / `maxReattach`）。
   - 需要上传数据/代码、训练后拉回 checkpoint 的任务，先调用 `colab_ensure_runtime({ spec })`。
3. **准备训练数据与脚本**
   - **本地文件**：调用 `colab_upload({ localPath, remotePath })` 上传训练脚本、配置与数据集（路径相对 `/content/`，超过 4 MiB 自动流式分块上传）。
   - **Google Drive 直连**：直接在 `colab_run_script` 中传 `drivePull: [{ drivePath, remotePath }]`（执行前递归拉取）和 `saveScriptToDrive`（执行前归档本地 `.py` 脚本）。**不要**在训练脚本里调用 `google.colab.drive.mount()`（无头运行会挂起）。
4. **启动训练（支持断流续接与 Drive 产物回传）**
   - 所有远程执行统一调用 `colab_run_script({ path, keep, maxReattach: 12, executionId, env, drivePull, drivePush, saveScriptToDrive })`（含短诊断脚本与正式训练脚本）。
   - 传入 `drivePush: [{ remotePath, drivePath }]` 时，服务端会在脚本完成后刷新 OAuth Token 并递归推送产物回 Drive（即使用户脚本报错也会尽力以 `allowMissing: true` 回传已有 checkpoint 再清理实例）。
   - Colab 单次 `execute_code` 上限约 600 秒；遇到超时或瞬断时，服务端会复用同一个 `executionId` 自动续接。更长时间训练请在脚本内定期把 checkpoint 写盘或同步外部存储，并配合多段轮询/恢复。
5. **拉回产物**
   - 若未使用 `drivePush` 回传到 Drive，训练完成后调用 `colab_download({ remotePath, localPath })` 将权重、日志或指标拉回本地。
6. **强制清理与零残留核查**
   - 完成后**务必**调用 `colab_delete` 释放 runtime，再调用 `colab_list` 确认账号下无残留占额实例。
