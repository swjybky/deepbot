# 文件预览与 Android 长按事项联动门禁

**后续补验：** [浏览器桥回归报告](../075906-isolated-preview-bridge/report.md)（run `1bb7d661905660bd`）。浏览器和原生均读到真实正文，全仓 10/10、聚合 passed，真实 Mac/物理 Android 仍未测。下文是首轮记录。

2026-11-28，同一主工作树。实现、原生图片/录屏、可复现协议用例与未验证项见[交付报告](../../../../reports/file-preview-v1/report.md)。
主截图：[Linux 原生 4.000 / 8 秒](../../../../reports/file-preview-v1/screenshots/linux-seek50.png)。

- 后续联验 run `518d95427edb09db`，sourceVersion `3ceb63689d5a402cd11f56c01af1590583a97c62d997cdb6b218b5eaf1112eb8`。最后一次产品源码修改后 `pnpm --silent verify check --run 518d95427edb09db`：**退出 0，10/10 passed，0 failed，0 blocked**。[完整 JSON](../../../../reports/file-preview-v1/evidence/verify-check.json)
- [功能地图](../../../../reports/file-preview-v1/evidence/map-check.log)覆盖 14 页、61 个入口及命令。[Markdown](../../../../reports/file-preview-v1/evidence/markdown.log) 10/10，[桌面](../../../../reports/file-preview-v1/evidence/ui-test.log) 136/136，[control](../../../../reports/file-preview-v1/evidence/control-test.log) 21/21。此结果供[Android 长按事项](../../../mobile/2026-11-28/073500-android-chat-actions-edge/report.md)关联，**不改写该轮原始失败记录**。
- 同一 run 的 [evidence report](../../../../reports/file-preview-v1/evidence/verification-report.json) 为 **failed：仅 ui:browser**，原生视觉复核 passed。浏览器沙箱桥未列入新预览协议，不是长按行为或上述全仓门禁失败。真实 Mac、物理 Android 未测。
