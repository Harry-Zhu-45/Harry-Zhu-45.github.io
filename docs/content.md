# 写文章

文章位于 `src/content/blog/**/*.md`。字段定义在 `src/content.config.ts`，站点和主题设置
在 `src/config.ts`。

## Frontmatter

每篇文章都以带 `---` 围栏的 frontmatter 开头：

```yaml
---
title: 标题
slug: translate/中文文章标题
pubDate: "2024-02-17T21:58:00+08:00"
updatedDate: "2024-02-18T20:07:00+08:00"
categories: [数学]
tags: [拓扑, 维度]
---
```

- **保留 `---` 围栏。** 缺少围栏时构建会报 `InvalidContentEntryDataError`，并提示
  `title`/`slug`/`pubDate` 为必填。
- **`slug` 必填且原样使用**，不做 slugify，也不做大小写折叠。约定 slug 等于
  `src/content/blog/` 下的路径去掉扩展名：
  `src/content/blog/software/Obsidian.md` → `software/Obsidian`。
- **日期带显式 `+08:00` 偏移**，让本机和 CI 构建落在同一天，从而生成相同的
  `/YYYY/MM/DD/<slug>/` URL。
- **`software/` 下的文章使用 `categories: []` 和 `tags: [软件]`。**
- 设 `draft: true` 可不发布；文件名以下划线开头的文章也会被排除。

## 数学公式与 PDF

行内公式用 `$...$`，块级公式用 `$$...$$`。

PDF 查看器放在 `public/pdfjs/`，PDF 文件放在 `public/pdf/`。
