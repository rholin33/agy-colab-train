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
3. **上传训练文件与数据**
   - 调用 `colab_upload({ localPath, remotePath })` 上传训练脚本、配置与数据集（路径相对 `/content/`，超过 4 MiB 自动流式分块上传）。
4. **启动训练（支持断流续接）**
   - 所有远程执行统一调用 `colab_run_script({ path, keep: true, maxReattach: 12, executionId, env })`（含短诊断脚本与正式训练脚本）。
   - Colab 单次 `execute_code` 上限约 600 秒；遇到超时或瞬断时，服务端会复用同一个 `executionId` 自动续接。更长时间训练请在脚本内定期把 checkpoint 写盘或同步外部存储，并配合多段轮询/恢复。
5. **拉回产物**
   - 训练完成后，调用 `colab_download({ remotePath, localPath })` 将权重、日志或指标拉回本地。
6. **强制清理与零残留核查**
   - 完成后**务必**调用 `colab_delete` 释放 runtime，再调用 `colab_list` 确认账号下无残留占额实例。
