# AGENTS.md

## Verification

- Code, layout, or config changes: run `npm run check` and `npm run build` (which also builds the Pagefind index).

- Route, post URL, or Astro path config changes: verify all 56 legacy URLs in `urls-baseline.txt` survive after `npm run build`:

  ```bash
  find dist -name index.html | sed 's|^dist||; s|index.html$||' | sort > /tmp/new.txt
  comm -23 urls-baseline.txt /tmp/new.txt
  ```

  Empty output means all legacy URLs are preserved.

- Pre-commit hooks (`prek run --all-files`) reject merge-conflict markers and added files over 10 MiB.

## Content (`src/content/blog/**/*.md`)

Schema is in `src/content.config.ts`. See `docs/content.md` for full authoring conventions (math, PDFs, drafts).

- **Fence frontmatter with `---`.** Missing fences fail the build with `InvalidContentEntryDataError` (`title`/`slug`/`pubDate` required).
- **`slug` is required and used verbatim** (no slugify or case folding). Keep filename and slug aligned (`src/content/blog/software/Obsidian.md` → `software/Obsidian`).
- **Dates require an explicit `+08:00` offset** so local and CI builds produce the same `/YYYY/MM/DD/<slug>/` URL.
- **`software/` posts use `categories: []` and `tags: [软件]`.**

## URL, Navigation, and Search

- **URL contract**: `build.format: 'directory'` and `trailingSlash: 'always'` in Astro config are load-bearing for static paths. See `docs/deployment.md` for deployment details.
- **Navigation & Swup**: `navBarConfig.links` in `src/config.ts` feeds both `src/components/Navbar.astro` and `src/components/widget/NavMenuPanel.astro` — add per-link attributes to both. `@swup/astro` swaps `main` and `#toc`; for a full-page load on a link, put `data-no-swup={l.noSwup ? '' : undefined}` directly on the `<a>` element (`data-no-swup={false}` still renders the attribute and breaks Swup for every nav link).
- **Pagefind indexing**: Opt-in via `data-pagefind-body` (currently on `src/components/misc/Markdown.astro` and the post route). Add it to any new page that should be searchable.

## Standalone sub-app (`public/eat/`)

`public/eat/` is the committed static build of 「今天吃什么」 served at `/eat/` (GitHub Pages copies it without rebuilding, and its nav link uses `noSwup: true`).

- Edit source in `apps/eat/`, run `npm --prefix apps/eat test`, and regenerate `public/eat/` with `npm run sync:eat` (do not hand-edit `public/eat/`).
- Read `apps/eat/AGENTS.md` before modifying anything under `apps/eat/`.
- **Local preview**: Serve both the blog (`http://localhost:4321/`) and the eat sub-app (`http://localhost:4321/eat/`) from the single root Astro server (`npm run preview` after `npm run sync:eat && npm run build`, or `npm run dev`). Do not launch a separate root server for `public/eat/` or `apps/eat/dist/pwa/`, and do not let Astro silently fall back to another port like `4322` — a different origin creates a separate empty IndexedDB and breaks the `/eat/` Service Worker scope. If `4321` is occupied, stop the existing preview server or report the conflict instead of switching ports.
