<script lang="ts">
import I18nKey from "@i18n/i18nKey";
import { i18n } from "@i18n/translation";
import Icon from "@iconify/svelte";
import { url } from "@utils/url-utils.ts";
import { onMount, tick } from "svelte";
import type { SearchResult } from "@/global";

type SearchStatus = "loading" | "ready" | "error";

const searchLabel = i18n(I18nKey.search);
let keyword = "";
let result: SearchResult[] = [];
let pagefindStatus: SearchStatus = "loading";
let searchStatus: SearchStatus = "ready";
let latestRequest = 0;
let panelOpen = false;
let desktopInput: HTMLInputElement;
let mobileInput: HTMLInputElement;
let searchToggle: HTMLButtonElement;

const fakeResult: SearchResult[] = [
	{
		url: url("/"),
		meta: {
			title: "This Is a Fake Search Result",
		},
		excerpt:
			"Because the search cannot work in the <mark>dev</mark> environment.",
	},
	{
		url: url("/"),
		meta: {
			title: "If You Want to Test the Search",
		},
		excerpt: "Try running <mark>npm build && npm preview</mark> instead.",
	},
];

async function openMobileSearch() {
	panelOpen = true;
	await tick();
	mobileInput.focus();
}

function togglePanel() {
	if (panelOpen) {
		panelOpen = false;
	} else {
		void openMobileSearch();
	}
}

function handleOutsideClick(event: MouseEvent) {
	if (event.target instanceof Element && !event.target.closest("#search-panel, #search-bar, #search-switch")) {
		panelOpen = false;
	}
}

function handleShortcut(event: KeyboardEvent) {
	if (event.key === "Escape" && panelOpen) {
		if (document.getElementById("search-panel")?.contains(document.activeElement)) {
			const searchControl = searchToggle.getClientRects().length > 0 ? searchToggle : desktopInput;
			searchControl.focus();
		}
		panelOpen = false;
		return;
	}

	const target = event.target;
	const isEditing = target instanceof HTMLElement &&
		(target.isContentEditable || target.closest("input, textarea, select, [role='textbox']"));
	if (event.key !== "/" || event.defaultPrevented || event.isComposing || event.ctrlKey ||
		event.metaKey || event.altKey || isEditing) return;

	event.preventDefault();
	if (desktopInput.getClientRects().length > 0) {
		panelOpen = true;
		desktopInput.focus();
	} else {
		void openMobileSearch();
	}
}

async function search(query: string, indexStatus: SearchStatus) {
	const request = ++latestRequest;
	result = [];
	searchStatus = query ? indexStatus : "ready";
	if (!query || indexStatus !== "ready") return;

	searchStatus = "loading";
	try {
		let matches = fakeResult;
		if (import.meta.env.PROD) {
			const response = await window.pagefind.search(query);
			if (request !== latestRequest) return;
			matches = await Promise.all(response.results.map((item) => item.data()));
		}
		if (request !== latestRequest) return;

		result = matches;
		searchStatus = "ready";
	} catch (error) {
		if (request !== latestRequest) return;

		console.error("Search error:", error);
		searchStatus = "error";
	}
}

onMount(() => {
	const listeners = new AbortController();
	const syncPagefindStatus = () => {
		if (import.meta.env.DEV || window.pagefind) {
			pagefindStatus = "ready";
		} else if (window.pagefindLoadFailed) {
			pagefindStatus = "error";
		}
	};
	document.addEventListener("pagefindready", syncPagefindStatus, { signal: listeners.signal });
	document.addEventListener("pagefindloaderror", syncPagefindStatus, { signal: listeners.signal });
	syncPagefindStatus();
	return () => listeners.abort();
});

$: query = keyword.trim();
$: void search(query, pagefindStatus);
</script>

<svelte:document on:click={handleOutsideClick} on:keydown={handleShortcut} />

<!-- search bar for desktop view -->
<div id="search-bar" class="hidden lg:flex transition-all items-center h-11 mr-2 rounded-lg
      bg-black/[0.04] hover:bg-black/[0.06] focus-within:bg-black/[0.06]
      focus-within:ring-2 focus-within:ring-[var(--primary)]
      dark:bg-white/5 dark:hover:bg-white/10 dark:focus-within:bg-white/10
">
    <Icon icon="material-symbols:search" class="absolute text-[1.25rem] pointer-events-none ml-3 transition my-auto text-black/30 dark:text-white/30"></Icon>
    <input placeholder={searchLabel} aria-label={searchLabel} aria-controls="search-panel"
           bind:this={desktopInput} bind:value={keyword}
           on:focus={() => (panelOpen = true)} on:input={() => (panelOpen = true)}
           class="transition-all pl-10 text-sm bg-transparent outline-0
         h-full w-40 active:w-60 focus:w-60 text-black/50 dark:text-white/50"
    >
</div>

<!-- toggle btn for phone/tablet view -->
<button type="button" on:click={togglePanel} bind:this={searchToggle} id="search-switch"
        aria-label={searchLabel} aria-expanded={panelOpen} aria-controls="search-panel"
        class="btn-plain scale-animation lg:!hidden rounded-lg w-11 h-11 active:scale-90">
    <Icon icon="material-symbols:search" class="text-[1.25rem]"></Icon>
</button>

<!-- search panel -->
<div id="search-panel" class="float-panel search-panel absolute md:w-[30rem]
top-20 left-4 md:left-[unset] right-4 shadow-2xl rounded-2xl p-2 {query ? "" : "lg:invisible lg:pointer-events-none"}"
     class:float-panel-closed={!panelOpen}>

    <!-- search bar inside panel for phone/tablet -->
    <div id="search-bar-inside" class="flex relative lg:hidden transition items-center h-11 rounded-xl
      bg-black/[0.04] hover:bg-black/[0.06] focus-within:bg-black/[0.06]
      focus-within:ring-2 focus-within:ring-[var(--primary)]
      dark:bg-white/5 dark:hover:bg-white/10 dark:focus-within:bg-white/10
  ">
        <Icon icon="material-symbols:search" class="absolute text-[1.25rem] pointer-events-none ml-3 transition my-auto text-black/30 dark:text-white/30"></Icon>
        <input placeholder={searchLabel} aria-label={searchLabel} bind:this={mobileInput} bind:value={keyword}
               class="pl-10 pr-3 w-full h-full text-sm bg-transparent outline-0 text-black/50 dark:text-white/50"
        >
    </div>

    <div role="status" class={query && (searchStatus !== "ready" || !result.length) ? "px-3 py-2 text-sm text-75" : "sr-only"}>
        {#if query}
            {#if searchStatus === "loading"}
                正在搜索…
            {:else if searchStatus === "error"}
                搜索暂不可用，请稍后重试。
            {:else if !result.length}
                未找到结果。
            {/if}
        {/if}
    </div>
    {#each result as item}
        <a href={item.url} on:click={() => (panelOpen = false)}
           class="transition first-of-type:mt-2 lg:first-of-type:mt-0 group block
       rounded-xl text-lg px-3 py-2 hover:bg-[var(--btn-plain-bg-hover)] active:bg-[var(--btn-plain-bg-active)]">
            <div class="transition text-90 inline-flex font-bold group-hover:text-[var(--primary)]">
                {item.meta.title}<Icon icon="fa6-solid:chevron-right" class="transition text-[0.75rem] translate-x-1 my-auto text-[var(--primary)]"></Icon>
            </div>
            <div class="transition text-sm text-50">
                {@html item.excerpt}
            </div>
        </a>
    {/each}
</div>

<style>
  input:focus {
    outline: 0;
  }
  .search-panel {
    max-height: calc(100vh - 100px);
    overflow-y: auto;
  }
</style>
