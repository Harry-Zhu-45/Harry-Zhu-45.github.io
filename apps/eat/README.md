# 今天吃什么：网页版源码

静态 PWA，发布路径为 `/eat/`。Python 3 用于生成和测试。本文的路径和命令均以博客仓库根目录为基准。

在博客根目录运行 `npm run sync:eat` 更新 `public/eat/`，再运行 `npm run build`。`npm run sync:eat -- --check` 仅检查 `apps/eat/` 能否生成合法产物，不比较现有发布文件。

`apps/eat/index.html` 是构建模板，保留旧脚本锚点供 `apps/eat/tools/prepare_pwa.py` 替换。运行生成器后才会得到可直接访问的 PWA 页面；无需提供模板中的 `api.js`。`apps/eat/pwa/` 包含 IndexedDB、离线缓存、导入导出及本地 API。

首次初始化使用 `apps/eat/pwa/validation.js` 中的默认可选项，提取自 `what-should-we-eat-2026-12-02.json`：58 个可选项、7 个别名、66 个标签，保留导出顺序，不包含历史记录。已有浏览器数据不会因默认列表更新而被覆盖。

运行 `npm --prefix apps/eat test` 验证生成器、Unicode casefold、UI、数据库和离线缓存。测试产物位于 `apps/eat/dist/pwa/`，不提交。

数据保存在每个浏览器自己的 IndexedDB 中。旧桌面 SQLite 数据需通过 schemaVersion=2 JSON 在目标网站手动导入。旧数据快照、可导入 JSON 和历史数据备份在博客根目录 `.local-backups/eat-20261006/`，该目录已被 Git 忽略，不属于网站发布内容；建议另存一份到备份盘。今后仅维护网页版，旧项目源码归档（含 Python 服务、Android 工程及旧 Git 历史）已删除。

## 店铺与备份

首页随机选店或按菜名搜索，点击店铺进入详情。每道菜可记录好吃或不好吃和 200 字以内的评价。浏览不计入历史，确认选店或点击「记录一次用餐」才会写入。改店名后历史保留当时的名称，统计按关联店铺汇总。

IndexedDB v2 自动升级原有数据库。设置页导出 schemaVersion=3 JSON，包含店铺、别名、标签、顺序、菜品、评价和用餐历史。迁移到新设备时选择「覆盖导入」可完整还原，不会混入新设备的默认店铺。旧版 v2 JSON 也可导入，但没有菜品，覆盖会清除本机已有的菜品评价。

「合并导入」按店名和店内菜名去重，保留本机冲突评价，历史按 ID 去重。覆盖、恢复或清空历史前自动保留快照，设置页最多保留最近 10 份。快照只在当前浏览器内有效，清除站点数据前请先导出 JSON。
