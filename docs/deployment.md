# 构建与部署

本文的路径和命令均以仓库根目录为基准。

## 环境要求

- Node.js 22.12 或更高版本。
- Astro 5.13.10，版本固定在 `package.json`。
- Python 3 仅用于生成和测试独立的 `public/eat/` 应用。

## 脚本

| 命令 | 用途 |
| --- | --- |
| `npm run dev` | 启动 Astro 开发服务器；终端按 Ctrl+C 停止。 |
| `npm run build` | 构建静态网站并生成 Pagefind 搜索索引。 |
| `npm run preview` | 预览构建产物。 |
| `npm run check` | 运行 Astro 和 TypeScript 诊断。 |
| `npm run sync:eat` | 从 `apps/eat/` 重新生成 `public/eat/`。 |

提交钩子使用 [prek](https://prek.j178.dev/installation/)：

```bash
prek install
prek run --all-files
```

钩子会检查合并冲突标记和超过 10 MiB 的新增文件。

## 搜索索引

Pagefind 采用显式索引：只有带 `data-pagefind-body` 的页面会被收录。该属性在
`src/components/misc/Markdown.astro` 和文章路由上，因此归档、标签和 `public/` 页面会自动
排除。新增需要搜索的页面时要自己加这个属性。

## URL 兼容

站点使用 `build.format: 'directory'` 和 `trailingSlash: 'always'`，两者都是静态路径的
依赖项。`urls-baseline.txt` 保存了 56 条必须继续可用的旧地址。

构建后与基线对比：

```bash
npm run build
find dist -name index.html | sed 's|^dist||; s|index.html$||' | sort > /tmp/new.txt
comm -23 urls-baseline.txt /tmp/new.txt
```

最后一条命令无输出，说明所有旧 URL 仍在。新增页面可以超出基线。

## 部署

推送 `main` 后，GitHub Actions 会部署到 GitHub Pages；仓库的 Pages 来源需设为
**GitHub Actions**。

Pages 构建直接复制 `public/eat/`，不会从 `apps/eat/` 重新生成。修改应用后先运行
`npm --prefix apps/eat test` 和 `npm run sync:eat`，再构建博客并提交生成结果。

Fuwari 源码和 MIT 许可保留在 `LICENSE-Fuwari`。

## 依赖安装

`package-lock.json` 使用公共 npm registry 的地址，保证 GitHub Actions 能稳定下载。本地仍可
配置镜像源；npm 默认会把 `registry.npmjs.org` 改写成当前配置的 registry。
