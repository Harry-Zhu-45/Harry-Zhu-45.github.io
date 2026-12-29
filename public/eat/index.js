"use strict";

var foodChoiceInput = document.getElementById("user-food-choice");
var displayFoodChoice = document.getElementById("display-food-choice");
var formError = document.getElementById("form-error");
var choiceFormError = document.getElementById("choice-form-error");
var appStatus = document.getElementById("app-status");
var retryLoadBtn = document.getElementById("retry-load-btn");
var foodChosen = document.getElementById("food-choice");
var selectionActions = document.getElementById("selection-actions");
var foodSearchInput = document.getElementById("food-search-input");
var foodSearchResults = document.getElementById("food-search-results");
var randomChoiceBtn = document.getElementById("random-choice-btn");
var addFoodChoiceBtn = document.getElementById("add-food-choice-btn");
var choiceFilterInput = document.getElementById("choice-filter-input");
var choiceFilterNote = document.getElementById("choice-filter-note");
var confirmChoiceBtn = document.getElementById("confirm-choice-btn");
var cancelChoiceBtn = document.getElementById("cancel-choice-btn");
var foodHistoryList = document.getElementById("food-history");
var clearHistoryBtn = document.getElementById("clear-history-btn");
var historyFilters = document.getElementById("history-filters");
var historyFilterButtons = document.querySelectorAll(".history-filter");
var historyNote = document.getElementById("history-note");
var historyMore = document.getElementById("history-more");
var historyMoreBtn = document.getElementById("history-more-btn");
var totalCount = document.getElementById("total-count");
var uniqueCount = document.getElementById("unique-count");
var foodRanking = document.getElementById("food-ranking");
var rankingNote = document.getElementById("ranking-note");
var rankingFilters = document.querySelectorAll(".ranking-filter");
var trendSummary = document.getElementById("trend-summary");
var exportDataBtn = document.getElementById("export-data-btn");
var importDataBtn = document.getElementById("import-data-btn");
var importFileInput = document.getElementById("import-file-input");
var importPreview = document.getElementById("import-preview");
var importSummary = document.getElementById("import-summary");
var mergeImportBtn = document.getElementById("merge-import-btn");
var replaceImportBtn = document.getElementById("replace-import-btn");
var navButtons = document.querySelectorAll(".nav-button");
var appViews = document.querySelectorAll(".app-view");

/*
 * 少数几处文案提到"本地服务""SQLite""data/backups"，那是桌面版的运行方式。
 * PWA 版跑在手机浏览器里、数据在 IndexedDB，同一句话就是错的（而且会让用户
 * 以为是电脑没开）。默认值保持桌面版原文，PWA 在 index.js 之前加载的
 * pwa-text.js 里整组覆盖——只有环境相关的文案走这张表，业务文案不动。
 */
var APP_TEXT = Object.assign({
    unavailable: "无法连接本地服务，数据没有加载。",
    reconnected: "已重新连接本地服务",
    clearHistoryConfirm: "将永久删除本机 SQLite 中的全部历史记录，且无法撤销。建议先导出备份。确定继续吗？",
    clearedWithSnapshot: function(target) {
        return "历史记录已清空，清空前的数据已备份到 " + target;
    },
    clearedWithoutSnapshot: "历史记录已清空（未能自动备份，请检查 data/backups 目录权限）",
    replaceWarning: "注意：未能自动备份，请检查 data/backups 目录权限"
}, window.AppText || {});

// 历史记录一次渲染多少条；「显示更多」每次再追加这么多条。
var HISTORY_BATCH = 20;

var state = {
    choices: [],
    history: [],
    pendingFoodChoice: null,
    loadFailed: false,
    // 添加别名、地点或标签后要重新聚焦的输入框（列表会整体重渲染）。
    focusMeta: null,
    // 哪些店铺展开了编辑器。放在 state 里而不是 DOM 上：
    // 每加一个别名、地点或标签列表都会整体重渲染，只认 DOM 的话编辑器会自己收起来。
    expandedChoices: {},
    // 展开的输入框里"打了字还没提交"的内容（键是 id + 类别）。
    // 筛选框每敲一个字、或在别处加一个别名，整张列表都会重建，
    // 不把草稿存在 state 里的话用户打了一半的字会被静默抹掉。
    metaDrafts: {},
    // 店铺列表的筛选词，同样要跨重渲染保留。
    choiceFilter: "",
    // 排行榜显示多少条；0 表示全部。只是界面偏好，不落库。
    rankingLimit: 10,
    // 历史记录的时间范围（天，0 表示全部）和当前范围内已渲染的条数。
    // 同样只是界面偏好，不落库；setState 不会覆盖它们。
    historyDays: 7,
    historyShown: HISTORY_BATCH
};
var pendingImport = null;
var pendingImportEmpty = false;

function setStatus(message, type) {
    appStatus.textContent = message || "";
    appStatus.className = message ? "app-status " + (type || "info") : "app-status";
}

function setFormError(message) {
    formError.textContent = message || "";
}

function setChoiceFormError(message) {
    choiceFormError.textContent = message || "";
}

// 「写操作」和「重新拉取状态」必须分开处理：
// 写成功但刷新失败时，不能把结果报成失败，否则用户会重试并写出重复记录。
// 返回值里的 refreshed 表示界面是否已经跟着更新，调用方据此恢复按钮状态。
async function runAction(action, successMessage, onError) {
    var result;
    try {
        result = await action();
    } catch (error) {
        if (onError) {
            onError(error.message);
        } else {
            setStatus(error.message, "error");
        }
        return { ok: false, value: null, refreshed: false };
    }

    var message = typeof successMessage === "function"
        ? successMessage(result)
        : successMessage;
    if (pendingImport) {
        hideImportPreview();
        importFileInput.value = "";
        message += "（数据已变化，请重新选择备份文件预览）";
    }
    setStatus(message, "success");

    try {
        await refreshState();
    } catch (error) {
        setStatus(message + "（但列表刷新失败，请手动刷新页面）", "error");
        return { ok: true, value: result, refreshed: false };
    }
    return { ok: true, value: result, refreshed: true };
}

function normalizeFoodName(value) {
    return value.trim().replace(/\s+/g, " ");
}

// 搜索规则（名字 / 别名 / 标签的匹配与打分）在 search.js 里，通过 AppSearch 使用。
// 放在独立文件是为了能用 node 直接跑 tests/test_search.js。

function showView(viewId) {
    appViews.forEach(function(view) {
        var isActive = view.id === viewId;
        view.hidden = !isActive;
        view.classList.toggle("active-view", isActive);
    });

    navButtons.forEach(function(button) {
        var isActive = button.dataset.view === viewId;
        button.classList.toggle("active", isActive);
        button.setAttribute("aria-current", isActive ? "page" : "false");
    });
}

function setState(nextState) {
    state.choices = Array.isArray(nextState.choices) ? nextState.choices : [];
    state.history = Array.isArray(nextState.history) ? nextState.history : [];
    // 展开态和草稿都是对当前列表的镜像，不能比列表活得更久：
    // 整表被换掉（重新加载、覆盖导入）之后，还留着旧键的状态会让
    // 用户从没打开过的新店铺自己展开，甚至带着上一份数据的草稿。
    var alive = {};
    state.choices.forEach(function(choice) {
        alive[choiceKey(choice)] = true;
    });
    Object.keys(state.expandedChoices).forEach(function(key) {
        if (!alive[key]) {
            delete state.expandedChoices[key];
        }
    });
    Object.keys(state.metaDrafts).forEach(function(key) {
        if (!alive[metaDraftOwner(key)]) {
            delete state.metaDrafts[key];
        }
    });
    state.loadFailed = false;
}

async function refreshState() {
    var nextState = await AppApi.getState();
    setState(nextState);
    renderAll();
}

// 加载失败时不能渲染「还没有选择记录」这类空状态文案：
// 那看起来和「数据丢了」一模一样。
function renderUnavailableStates() {
    var message = APP_TEXT.unavailable;
    [displayFoodChoice, foodSearchResults, foodHistoryList].forEach(function(container) {
        container.replaceChildren();
        var item = document.createElement("li");
        item.classList.add("empty-history");
        item.textContent = message;
        container.appendChild(item);
    });

    foodRanking.replaceChildren();
    var rankingItem = document.createElement("li");
    rankingItem.textContent = message;
    foodRanking.appendChild(rankingItem);
    rankingNote.textContent = "";
    // 列表已经被换成"无法连接"了，上面还留着"共 43 家店铺"会自相矛盾。
    setFilterNoteText("");

    totalCount.textContent = "—";
    uniqueCount.textContent = "—";
    trendSummary.textContent = message;
    clearHistoryBtn.disabled = true;
    // 列表已经被换成"无法连接"，筛选和展开控件留着只会让人误以为还能操作。
    historyFilters.hidden = true;
    setHistoryNoteText("");
    historyMore.hidden = true;
}

async function loadState() {
    retryLoadBtn.disabled = true;
    try {
        var initialState = await AppApi.initialize();
        setState(initialState);
        retryLoadBtn.hidden = true;
        renderAll();
        if (initialState.migrationWarning) {
            setStatus(initialState.migrationWarning, "error");
        }
        return true;
    } catch (error) {
        state.loadFailed = true;
        state.choices = [];
        state.history = [];
        retryLoadBtn.hidden = false;
        renderAll();
        setStatus(error.message, "error");
        return false;
    } finally {
        retryLoadBtn.disabled = false;
    }
}

// 别名、地点和标签只有请求字段和文案不同，读写共用一套实现。
var META_CONFIG = {
    aliases: { field: "alias", label: "别名", placeholder: "加别名（如 KFC）" },
    locations: { field: "location", label: "地点", placeholder: "加地点（如 梅园）" },
    tags: { field: "tag", label: "标签", placeholder: "加标签（如 快餐）" }
};

// /api/state 下发的是 {id, alias}/{id, location}/{id, tag}；这里同时容忍裸字符串，
// 免得一份手写的 state 把整个渲染打断。
function metaValue(item, key) {
    if (item && typeof item === "object" && typeof item[key] === "string") {
        return item[key];
    }
    return typeof item === "string" ? item : "";
}

function metaItems(value) {
    return Array.isArray(value) ? value : [];
}

// 展开态和草稿按「id + 名字」索引，不是只按 id：
// 重新加载或覆盖导入之后，同一个 id 可能落到另一个店铺上，
// 只认 id 的话新店铺会莫名带着上一个的展开状态和没提交的草稿。
function choiceKey(choice) {
    return choice.id + "|" + choice.name;
}

// 草稿的键：一个店铺的别名、地点和标签各存一份。
function metaDraftKey(choice, kind) {
    return choiceKey(choice) + "|" + kind;
}

// 从草稿键取回它属于哪个店铺（去掉末尾的类别）。
function metaDraftOwner(key) {
    return String(key).slice(0, String(key).lastIndexOf("|"));
}

// 改名时同步迁移展开态和元信息草稿的键，避免 setState 按新名字裁剪掉它们。
function migrateChoiceState(oldKey, newKey) {
    if (!oldKey || !newKey || oldKey === newKey) {
        return;
    }
    if (Object.prototype.hasOwnProperty.call(state.expandedChoices, oldKey)) {
        state.expandedChoices[newKey] = state.expandedChoices[oldKey];
        delete state.expandedChoices[oldKey];
    }
    var prefix = oldKey + "|";
    Object.keys(state.metaDrafts).forEach(function(key) {
        if (key.indexOf(prefix) === 0) {
            state.metaDrafts[newKey + key.slice(oldKey.length)] = state.metaDrafts[key];
            delete state.metaDrafts[key];
        }
    });
}

function setMetaDraft(key, value) {
    if (value) {
        state.metaDrafts[key] = value;
    } else {
        delete state.metaDrafts[key];
    }
}

// 折叠状态只显示"已经有什么"，不显示任何输入框和删除按钮：
// 预览块就是没有 × 的标签块，由 CSS 换成同名样式。
function createMetaChip(kind, item, choice, preview) {
    var config = META_CONFIG[kind];
    var value = metaValue(item, config.field);
    var chip = document.createElement("span");

    chip.classList.add("meta-chip");
    if (preview) {
        chip.classList.add("meta-chip-preview");
    }
    chip.appendChild(document.createTextNode(value));

    if (preview) {
        return chip;
    }

    var removeButton = document.createElement("button");
    var icon = document.createElement("span");
    removeButton.type = "button";
    removeButton.setAttribute("aria-label", "删除" + config.label + " " + value);
    icon.classList.add("delete-icon");
    icon.setAttribute("aria-hidden", "true");
    icon.textContent = "×";
    removeButton.appendChild(icon);
    removeButton.addEventListener("click", function() {
        removeChoiceMeta(choice.id, kind, item.id, removeButton);
    });

    chip.appendChild(removeButton);
    return chip;
}

// 一行只读预览：别名、地点和标签分别成行，且带类别前缀。
// 没有值的类别不渲染空行，折叠态就不会被空格子撑高。
function createMetaPreviewRow(kind, choice) {
    var values = metaItems(choice[kind]);
    if (values.length === 0) {
        return null;
    }

    var row = document.createElement("div");
    var label = document.createElement("span");

    row.classList.add("meta-preview-row");
    row.classList.add("meta-preview-" + kind);
    label.classList.add("meta-preview-label");
    label.textContent = META_CONFIG[kind].label;
    row.appendChild(label);

    values.forEach(function(item) {
        row.appendChild(createMetaChip(kind, item, choice, true));
    });
    return row;
}

function createMetaRow(kind, choice) {
    var config = META_CONFIG[kind];
    var row = document.createElement("div");
    var label = document.createElement("span");
    var input = document.createElement("input");
    var addButton = document.createElement("button");
    var values = metaItems(choice[kind]);

    row.classList.add("meta-row");
    label.classList.add("meta-label");
    label.textContent = config.label;
    row.appendChild(label);

    values.forEach(function(item) {
        row.appendChild(createMetaChip(kind, item, choice));
    });

    input.type = "text";
    input.classList.add("meta-input");
    input.maxLength = 40;
    input.placeholder = config.placeholder;
    input.setAttribute("aria-label", "为 " + choice.name + " 添加" + config.label);
    // 焦点在整张列表挂到 DOM 之后才恢复（见 renderFoodChoices）：
    // 对还没插入文档的元素调用 focus() 是空操作。
    input.dataset.metaKind = kind;
    input.dataset.choiceId = choice.id;
    // 把没提交的草稿填回去：列表会为了别的原因整体重建，
    // 用户打了一半的内容不该跟着消失。
    input.value = state.metaDrafts[metaDraftKey(choice, kind)] || "";
    input.addEventListener("input", function() {
        setMetaDraft(metaDraftKey(choice, kind), input.value);
    });
    addButton.type = "button";
    addButton.classList.add("meta-add");
    addButton.textContent = "添加";
    addButton.addEventListener("click", function() {
        addChoiceMeta(choice, kind, input);
    });
    input.addEventListener("keydown", function(event) {
        if (event.key === "Enter") {
            event.preventDefault();
            addChoiceMeta(choice, kind, input);
        }
    });

    row.appendChild(input);
    row.appendChild(addButton);
    return row;
}

// 列表里筛选是不是"没有同时包含所有词，退而显示部分匹配"。
// searchChoices 的 partial 就是这个意思，写下来给状态栏用文案说明。
var filterPartial = false;

// 按筛选词挑出要显示的店铺。没有筛选词就原样返回整个列表。
// 复用首页那套匹配（名字/别名/地点/标签 + 归一化），而不是另写一遍 indexOf：
// 搜「kfc」能通过别名找到肯德基，「快餐」能通过标签找到它。
function visibleChoices() {
    var keyword = state.choiceFilter;
    filterPartial = false;
    var pool = state.choices.filter(function(shop) {
        return shopFilter === "archived" ? Boolean(shop.archived) : !shop.archived;
    });
    if (!keyword) {
        return pool;
    }

    var result = AppSearch.searchChoices(pool, keyword);
    filterPartial = result.partial;
    // 管理列表要稳定顺序：按店铺目前的位置排，不按匹配得分排，
    // 否则筛选项的先后会随输入变化跳来跳去。
    return result.matches
        .slice()
        .sort(function(left, right) { return left.index - right.index; })
        .map(function(match) { return match.choice; });
}

function updateFilterNote(shown, groupCount) {
    var activeTotal = state.choices.filter(function(shop) { return !shop.archived; }).length;
    var archivedTotal = state.choices.length - activeTotal;
    var facetSummary = activeFacetSummary();
    var facetSuffix = facetSummary ? "（" + facetSummary + "）" : "";
    var groupSuffix = shopFacets.groupByBrand && typeof groupCount === "number" && groupCount < shown
        ? "按品牌合并为 " + groupCount + " 项。"
        : "";
    if (shopFilter === "archived") {
        if (archivedTotal === 0) {
            setFilterNoteText("暂无已归档店铺。");
            return;
        }
        if (!state.choiceFilter && !facetSummary) {
            setFilterNoteText("共 " + archivedTotal + " 家已归档店铺。" + groupSuffix);
            return;
        }
        if (shown === 0) {
            setFilterNoteText(state.choiceFilter
                ? "没有匹配「" + state.choiceFilter + "」的已归档店铺" + facetSuffix + "。"
                : "暂无符合筛选条件的已归档店铺" + facetSuffix + "。");
            return;
        }
        var archivedNote = "筛选出 " + shown + " / " + archivedTotal + " 家已归档店铺" + facetSuffix + "。" + groupSuffix;
        if (filterPartial) {
            archivedNote += "没有店铺同时包含全部关键词，下面是部分匹配。";
        }
        setFilterNoteText(archivedNote);
        return;
    }
    if (state.choices.length === 0) {
        setFilterNoteText("还没有店铺，先在上面的输入框里添加。");
        return;
    }
    if (activeTotal === 0 && !state.choiceFilter && !facetSummary) {
        setFilterNoteText("暂无使用中的店铺（" + archivedTotal + " 家已归档，可切换到「已归档」查看）。");
        return;
    }
    if (!state.choiceFilter && shopFilter === "all" && !facetSummary) {
        setFilterNoteText("共 " + activeTotal + " 家店铺" + (archivedTotal ? "（另 " + archivedTotal + " 家已归档）" : "") + "。" + groupSuffix);
        return;
    }
    if (!shown && !state.choiceFilter) {
        return setFilterNoteText("暂无符合条件的店铺" + facetSuffix);
    }
    if (shown === 0) {
        setFilterNoteText("没有匹配「" + state.choiceFilter + "」的店铺" + facetSuffix + "。");
        return;
    }
    var note = "筛选出 " + shown + " / " + activeTotal + " 家店铺" + facetSuffix + "。" + groupSuffix;
    if (filterPartial) {
        note += "没有店铺同时包含全部关键词，下面是部分匹配。";
    }
    setFilterNoteText(note);
}

// #choice-filter-note 是 aria-live 区域：内容没变就不要重新赋值，
// 否则每次和筛选无关的重渲染都会让屏幕阅读器念一遍同样的句子。
function setFilterNoteText(text) {
    if (choiceFilterNote.textContent !== text) {
        choiceFilterNote.textContent = text;
    }
}

// 历史记录条数说明也是 aria-live 区域，同样只在内容变化时写入。
function setHistoryNoteText(text) {
    if (historyNote.textContent !== text) {
        historyNote.textContent = text;
    }
}

// 展开/收起就在原地改这一张卡片，不走整表重渲染。
// 重渲染会把其它已经展开的卡片里"输入到一半、还没提交"的文字一起抹掉。
// focusInput 只在用户主动展开时为真：渲染时恢复已展开的卡片不能抢焦点，
// 否则添加店铺之后，焦点会被列表从添加框里拽走。
function setChoiceEditorOpen(choice, listItem, open, focusInput) {
    var meta = listItem.querySelector(".choice-meta");
    var button = listItem.querySelector(".edit-choice");

    if (open) {
        if (meta) {
            return;
        }
        meta = document.createElement("div");
        meta.classList.add("choice-meta");
        meta.id = "choice-meta-" + choice.id;
        meta.appendChild(createMetaRow("aliases", choice));
        meta.appendChild(createMetaRow("locations", choice));
        meta.appendChild(createMetaRow("tags", choice));
        listItem.appendChild(meta);
        listItem.classList.add("choice-expanded");
        if (focusInput) {
            // 展开就是为了改东西，别让用户再点一次输入框。
            var input = meta.querySelector(
                'input[data-choice-id="' + choice.id + '"][data-meta-kind="aliases"]'
            );
            if (input) {
                input.focus();
            }
        }
    } else {
        if (!meta) {
            return;
        }
        // 收起会把输入框从文档里删掉。如果焦点正落在里面，浏览器会把焦点
        // 丢回 <body>，键盘用户就"迷路"了——把焦点交回那个「编辑」按钮。
        if (focusInput && meta.contains(document.activeElement)) {
            if (button) {
                button.focus();
            }
        }
        meta.remove();
        listItem.classList.remove("choice-expanded");
    }

    if (button) {
        button.setAttribute("aria-expanded", open ? "true" : "false");
        // aria-controls 只在目标真的存在时才写：折叠态下 .choice-meta 还没建，
        // 指着一个不存在的 id 是无效引用。
        if (open) {
            button.setAttribute("aria-controls", "choice-meta-" + choice.id);
        } else {
            button.removeAttribute("aria-controls");
        }
        button.textContent = open ? "收起" : "编辑";
        button.setAttribute("aria-label",
            (open ? "收起 " : "编辑 ") + choice.name + " 的别名、地点和标签");
    }
}

function findChoice(choiceId) {
    return state.choices.find(function(choice) {
        return String(choice.id) === String(choiceId);
    }) || null;
}

function toggleChoiceEditor(choiceId, listItem) {
    var choice = findChoice(choiceId);
    if (!choice) {
        return;
    }
    var open = !state.expandedChoices[choiceKey(choice)];

    if (open) {
        state.expandedChoices[choiceKey(choice)] = true;
    } else {
        delete state.expandedChoices[choiceKey(choice)];
    }
    setChoiceEditorOpen(choice, listItem, open, true);
}

function createExpandButton(choice, expanded, listItem) {
    var button = document.createElement("button");
    button.type = "button";
    button.classList.add("edit-choice");
    button.dataset.id = choice.id;
    button.setAttribute("aria-expanded", expanded ? "true" : "false");
    // 折叠态还没有 .choice-meta 这个元素，先不写 aria-controls（展开时补上）。
    if (expanded) {
        button.setAttribute("aria-controls", "choice-meta-" + choice.id);
    }
    button.setAttribute("aria-label",
        (expanded ? "收起 " : "编辑 ") + choice.name + " 的别名、地点和标签");
    button.textContent = expanded ? "收起" : "编辑";
    button.addEventListener("click", function() {
        toggleChoiceEditor(choice.id, listItem);
    });
    return button;
}

function renderFoodChoices() {
    const tabPool = state.choices.filter(shop => shopFilter === "archived" ? Boolean(shop.archived) : !shop.archived);
    renderShopFacetControls(tabPool);
    const choices = visibleChoices().filter(shop => {
        if (!matchesShopFacets(shop, shopFacets)) return false;
        if (shopFilter === "all" || shopFilter === "archived") return true;
        return activeDishes(shop).length > 0 === (shopFilter === "rated");
    });
    displayFoodChoice.replaceChildren();
    if (shopFacets.groupByBrand) {
        const groups = groupChoicesByBrand(choices);
        updateFilterNote(choices.length, groups.length);
        for (const group of groups) {
            if (group.brand && group.shops.length > 1) {
                displayFoodChoice.appendChild(renderBrandGroupRow(group));
            } else {
                displayFoodChoice.appendChild(renderShopRow(group.shops[0]));
            }
        }
    } else {
        updateFilterNote(choices.length);
        choices.forEach(shop => displayFoodChoice.appendChild(renderShopRow(shop)));
    }
    renderDetail();
    restoreMetaFocus();
}

function renderShopEditor(choice) {
    var expanded = Boolean(state.expandedChoices[choiceKey(choice)]);
    var listItem = document.createElement("li");
    var head = document.createElement("div");
    var name = document.createElement("span");
    var actions = document.createElement("div");
    var button = document.createElement("button");
    listItem.dataset.id = choice.id;
    head.classList.add("choice-head");
    name.classList.add("choice-name");
    name.textContent = choice.name;
    head.appendChild(name);
    actions.classList.add("choice-actions");
    actions.appendChild(action("改名", () => {
        const input = document.createElement("input");
        input.value = choice.name;
        input.setAttribute("aria-label", "修改店名");
        const sync = historySyncOption(choice.id, choice.name);
        const save = action("保存", async () => {
            save.disabled = true;
            const oldKey = choiceKey(choice);
            const outcome = await runAction(async () => {
                const result = await AppApi.renameShop(choice.id, input.value, { updateHistory: sync.checkbox.checked });
                migrateChoiceState(oldKey, choiceKey(result.choice));
                return result;
            }, result => result.updatedHistoryCount
                ? "店名已更新，已同步 " + result.updatedHistoryCount + " 条历史" : "店名已更新");
            if (!outcome.ok) save.disabled = false;
        });
        head.replaceChildren(input, sync.label, save, action("取消", () => head.replaceChildren(name, actions)));
        input.focus();
    }));
    actions.appendChild(createExpandButton(choice, expanded, listItem));
    button.type = "button";
    button.classList.add("delete-choice");
    button.dataset.id = choice.id;
    button.setAttribute("aria-label", "删除 " + choice.name);
    button.textContent = "删除";
    button.addEventListener("click", function() {
        var childCount = state.choices.filter(function(item) { return item.parentId === choice.id; }).length;
        var message = "删除「" + choice.name + "」及其 " + (choice.dishes || []).length + " 道菜和评价？用餐历史会保留。";
        if (childCount) {
            message += "下属 " + childCount + " 个档口将解除父级归属。";
        }
        if (window.confirm(message)) {
            deleteFoodChoice(choice.id, button);
        }
    });
    actions.appendChild(button);
    head.appendChild(actions);
    listItem.appendChild(head);
    var preview = document.createElement("div");
    preview.classList.add("choice-preview");
    // 别名在前：搜「KFC」靠的就是它，比标签更常看。
    ["aliases", "locations", "tags"].forEach(function(kind) {
        var row = createMetaPreviewRow(kind, choice);
        if (row) {
            preview.appendChild(row);
        }
    });
    if (preview.children.length > 0) {
        listItem.appendChild(preview);
    }
    if (expanded) {
        setChoiceEditorOpen(choice, listItem, true);
    }
    return listItem;
}

// 刚加进去的店铺排在列表最后，多半在视口外：滚到可见处，用户才看得到加成功了。
// 刻意不抢焦点：用户刚在添加框里打完字，可能还要接着加下一个，
// 把焦点拽到新卡片的别名输入框会让他下一次输入落到错的地方。
function revealChoice(choiceId) {
    var items = displayFoodChoice.children;
    for (var index = 0; index < items.length; index += 1) {
        if (String(items[index].dataset.id) !== String(choiceId)) {
            continue;
        }
        var item = items[index];
        // node 的 DOM 桩没有 scrollIntoView，浏览器里才有。
        if (typeof item.scrollIntoView === "function") {
            item.scrollIntoView({ block: "nearest" });
        }
        return;
    }
}

// 添加别名、地点或标签后列表会整体重渲染：把焦点放回同一个输入框，方便连续加几条。
function restoreMetaFocus() {
    var pending = state.focusMeta;
    if (!pending) {
        return;
    }
    state.focusMeta = null;
    var selector = 'input[data-choice-id="' + pending.choiceId
        + '"][data-meta-kind="' + pending.kind + '"]';
    var target = byId("shop-editor").querySelector(selector) || displayFoodChoice.querySelector(selector);
    if (target) {
        target.focus();
    }
}

function searchMetaSummary(choice) {
    var parts = [];
    var aliases = metaItems(choice.aliases);
    var locations = metaItems(choice.locations);
    var tags = metaItems(choice.tags);
    if (choice.kind && choice.kind !== "shop") {
        parts.push("类型 " + shopKindLabel(choice.kind));
    }
    if (choice.brand) {
        parts.push("品牌 " + choice.brand);
    }
    if (aliases.length) {
        parts.push("别名 " + aliases.map(function(item) {
            return metaValue(item, "alias");
        }).join("、"));
    }
    if (locations.length) {
        parts.push("地点 " + locations.map(function(item) {
            return metaValue(item, "location");
        }).join("、"));
    }
    if (tags.length) {
        parts.push("标签 " + tags.map(function(item) {
            return metaValue(item, "tag");
        }).join("、"));
    }
    return parts.join(" · ");
}

function renderFoodSearchResults() {
    foodSearchResults.replaceChildren();
    var activePool = state.choices.filter(function(shop) { return !shop.archived; });
    var archivedPool = state.choices.filter(function(shop) { return Boolean(shop.archived); });
    var result = AppSearch.searchChoices(activePool, foodSearchInput.value);
    var archivedResult = archivedPool.length
        ? AppSearch.searchChoices(archivedPool, foodSearchInput.value)
        : { matches: [] };

    byId("recent-block").hidden = Boolean(result.keyword);
    if (!result.keyword) {
        var promptItem = document.createElement("li");
        promptItem.classList.add("visually-hidden");
        promptItem.textContent = "输入关键词开始搜索。";
        foodSearchResults.appendChild(promptItem);
        return;
    }

    if (result.matches.length === 0) {
        var emptyItem = document.createElement("li");
        emptyItem.classList.add("empty-search");
        emptyItem.textContent = archivedResult.matches.length
            ? "未找到使用中的匹配店铺。另有 " + archivedResult.matches.length + " 家已归档店铺匹配，可在「店铺 → 已归档」查看。"
            : "没有找到匹配的店铺。可以在「店铺」里添加它，或给已有店铺加一个别名、地点或标签。";
        foodSearchResults.appendChild(emptyItem);
        return;
    }

    if (result.partial) {
        var noteItem = document.createElement("li");
        noteItem.classList.add("search-partial-note");
        noteItem.textContent = "没有同时匹配全部关键词的店铺，以下是匹配任一关键词的结果：";
        foodSearchResults.appendChild(noteItem);
    }

    result.matches.forEach(function(match) {
        var choice = match.choice;
        var resultItem = document.createElement("li");
        var resultButton = document.createElement("button");
        var nameSpan = document.createElement("span");
        var dishSummary = matchedDishes(choice, result.keyword);
        var metaText = [searchMetaSummary(choice), dishSummary ? "菜品 " + dishSummary : ""].filter(Boolean).join(" · ");

        resultButton.type = "button";
        nameSpan.textContent = choice.name;
        resultButton.appendChild(nameSpan);
        if (metaText) {
            var metaSpan = document.createElement("span");
            metaSpan.classList.add("search-result-meta");
            metaSpan.textContent = metaText;
            resultButton.appendChild(metaSpan);
        }
        resultButton.addEventListener("click", function() {
            openShop(choice.id);
        });
        resultItem.appendChild(resultButton);
        foodSearchResults.appendChild(resultItem);
    });

    if (archivedResult.matches.length) {
        var archivedHint = document.createElement("li");
        archivedHint.classList.add("search-partial-note");
        archivedHint.textContent = "另有 " + archivedResult.matches.length + " 家已归档店铺匹配，可在「店铺 → 已归档」查看。";
        foodSearchResults.appendChild(archivedHint);
    }
}

function formatHistoryDate(selectedAt) {
    var date = new Date(selectedAt);
    if (isNaN(date.getTime())) {
        return "时间无效";
    }
    return date.toLocaleString("zh-CN", {
        year: "numeric",
        month: "numeric",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit"
    });
}

function padTwo(value) {
    return ("0" + value).slice(-2);
}

// <input type="datetime-local"> 只认本机时区的 "YYYY-MM-DDTHH:MM"，不带时区信息。
// 存的是 UTC，所以进出这个控件都要显式换算，不能直接 slice ISO 字符串。
function toLocalDateTimeValue(selectedAt) {
    var date = new Date(selectedAt);
    if (isNaN(date.getTime())) {
        return "";
    }
    return date.getFullYear() + "-" + padTwo(date.getMonth() + 1) + "-" + padTwo(date.getDate())
        + "T" + padTwo(date.getHours()) + ":" + padTwo(date.getMinutes());
}

function fromLocalDateTimeValue(value) {
    // 不带时区的日期时间按本机时区解释，再转成 UTC ISO 发给后端。
    var date = new Date(value);
    if (isNaN(date.getTime())) {
        return null;
    }
    return date.toISOString();
}

// 以本机时区的今天 0 点为基准，返回近 days 天的起点；0 表示不限。
function historyRangeStart(days) {
    if (!days) {
        return null;
    }
    var start = new Date();
    start.setHours(0, 0, 0, 0);
    start.setDate(start.getDate() - (days - 1));
    return start;
}

function historyRangeLabel(days) {
    return days > 0 ? "近 " + days + " 天" : "全部";
}

// 隐藏「显示更多」时把焦点交回当前筛选按钮：键盘用户按 Enter 展开
// 最后一批后，按钮会从文档里消失，焦点不能就这么掉到 body 上。
function focusActiveHistoryFilter() {
    for (var index = 0; index < historyFilterButtons.length; index += 1) {
        if (historyFilterButtons[index].classList.contains("active")) {
            historyFilterButtons[index].focus();
            return;
        }
    }
    if (historyFilterButtons.length > 0) {
        historyFilterButtons[0].focus();
    }
}

function historyLabel(item, linked) {
    const meal = item.items?.map(dish => dish.name).join("、") || item.food;
    const spot = item.spotNameSnapshot ?? linked?.name;
    return spot && spot !== meal ? meal + " · " + spot : meal;
}

function renderHistory() {
    // 加载失败时 renderUnavailableStates() 已经写好错误文案；筛选或
    // 「显示更多」的点击不能把它覆盖成「还没有选择记录」。
    if (state.loadFailed) {
        return;
    }
    historyFilters.hidden = false;

    historyFilterButtons.forEach(function(button) {
        var isActive = Number(button.dataset.days) === state.historyDays;
        button.classList.toggle("active", isActive);
        button.setAttribute("aria-pressed", isActive ? "true" : "false");
    });

    foodHistoryList.replaceChildren();
    clearHistoryBtn.disabled = state.history.length === 0;

    if (state.history.length === 0) {
        setHistoryNoteText("");
        historyMore.hidden = true;
        var emptyItem = document.createElement("li");
        emptyItem.classList.add("empty-history");
        emptyItem.textContent = "还没有选择记录。";
        foodHistoryList.appendChild(emptyItem);
        return;
    }

    var start = historyRangeStart(state.historyDays);
    var inRange = state.history.filter(function(item) {
        // 时间戳损坏（Invalid Date）的记录不进任何范围，只在「全部」里出现。
        return !start || new Date(item.selectedAt) >= start;
    });
    var label = historyRangeLabel(state.historyDays);

    if (inRange.length === 0) {
        setHistoryNoteText(label + "：共 0 条。");
        historyMore.hidden = true;
        var rangeEmptyItem = document.createElement("li");
        rangeEmptyItem.classList.add("empty-history");
        rangeEmptyItem.textContent = label + "没有记录。切换到「全部」查看更早的记录。";
        foodHistoryList.appendChild(rangeEmptyItem);
        return;
    }

    var visible = inRange.slice(0, state.historyShown);

    let lastDay;
    visible.forEach(function(item) {
        var historyItem = document.createElement("li");
        const linked = findChoice(item.shopId);
        var details = linked ? action("", () => openShop(linked.id), "link") : document.createElement("span");
        var actions = document.createElement("span");

        details.classList.add("history-details");
        actions.classList.add("history-actions");
        historyItem.dataset.id = item.id;
        const day = new Date(item.selectedAt).toLocaleDateString();
        if (lastDay !== day) historyItem.dataset.day = day;
        lastDay = day;
        details.textContent = historyLabel(item, linked) + " · " + formatHistoryDate(item.selectedAt)
            + (item.note ? " · 备注：" + item.note : "");
        historyItem.appendChild(details);

        if (item.editable || item.deletable) {
            var editButton = document.createElement("button");
            var deleteButton = document.createElement("button");

            if (item.editable) {
                editButton.type = "button";
                editButton.textContent = "编辑";
                editButton.addEventListener("click", function() {
                    editHistoryItem(item.id);
                });
                actions.appendChild(editButton);
            }

            // deletable 由 store 计算：正常记录与时间戳损坏或落在未来的记录均可删。
            if (item.deletable) {
                deleteButton.type = "button";
                deleteButton.textContent = "删除";
                deleteButton.addEventListener("click", function() {
                    deleteHistoryItem(item.id, deleteButton);
                });
                actions.appendChild(deleteButton);
            }

            historyItem.appendChild(actions);
        }

        foodHistoryList.appendChild(historyItem);
    });

    var remaining = inRange.length - visible.length;
    if (remaining > 0) {
        setHistoryNoteText(label + "：共 " + inRange.length + " 条，当前显示 "
            + visible.length + " 条。");
        historyMore.hidden = false;
        historyMoreBtn.textContent = "显示更多（还有 " + remaining + " 条）";
    } else {
        setHistoryNoteText(label + "：共 " + inRange.length + " 条，已全部显示。");
        if (document.activeElement === historyMoreBtn) {
            focusActiveHistoryFilter();
        }
        historyMore.hidden = true;
    }
}

// 排行榜用原生 DOM + CSS 画横向条形图：条形长度按「相对最高次数」缩放，
// 这样榜首永远是满格，后面几条的差距一眼能看出来；百分比按总次数算在文字里。
// 不引入图表库、SVG 或 canvas：断网要能用，node 的 DOM 桩也要能验证。
function buildRanking() {
    const shops = new Map(state.choices.map(shop => [shop.id, shop]));
    const liveNames = new Set(state.choices.map(shop => shop.name));
    const counts = new Map();
    for (const row of state.history) {
        const linked = row.shopId !== null && row.shopId !== undefined && shops.has(row.shopId);
        // 删除后重新添加同名店铺时，旧记录与孤儿 shopId 按食物名单独统计，不并入新店或互相混并。
        const key = linked ? "shop:" + row.shopId : "food:" + row.food;
        const shop = linked ? shops.get(row.shopId) : null;
        const rawLabel = shop ? shop.name : row.food;
        const food = shop
            ? (shop.archived ? shop.name + "（已归档）" : shop.name)
            : (liveNames.has(rawLabel) ? rawLabel + "（已删或未关联）" : rawLabel);
        const entry = counts.get(key) || { food, count: 0, linked };
        entry.count++;
        counts.set(key, entry);
    }
    return [...counts.values()].sort((a, b) => b.count - a.count || (b.linked ? 1 : 0) - (a.linked ? 1 : 0) || a.food.localeCompare(b.food));
}

function renderRanking(ranking, total) {
    foodRanking.replaceChildren();

    rankingFilters.forEach(function(button) {
        var isActive = Number(button.dataset.limit) === state.rankingLimit;
        button.classList.toggle("active", isActive);
        button.setAttribute("aria-pressed", isActive ? "true" : "false");
    });

    if (ranking.length === 0) {
        rankingNote.textContent = "";
        var emptyRanking = document.createElement("li");
        emptyRanking.classList.add("empty-history");
        emptyRanking.textContent = "还没有足够的数据。";
        foodRanking.appendChild(emptyRanking);
        return;
    }

    var limit = state.rankingLimit;
    var visible = limit > 0 ? ranking.slice(0, limit) : ranking;
    var maxCount = ranking[0].count;

    visible.forEach(function(entry) {
        var item = document.createElement("li");
        var label = document.createElement("span");
        var track = document.createElement("span");
        var bar = document.createElement("span");
        var value = document.createElement("span");

        item.classList.add("ranking-item");
        label.classList.add("ranking-label");
        label.textContent = entry.food;
        // 条形本身是装饰，次数和占比已经写在文字里，别让读屏器重复念一遍。
        track.classList.add("ranking-bar-track");
        track.setAttribute("aria-hidden", "true");
        bar.classList.add("ranking-bar");
        bar.style.width = Math.round((entry.count / maxCount) * 100) + "%";
        value.classList.add("ranking-count");
        value.textContent = entry.count + " 次 · " + Math.round((entry.count / total) * 100) + "%";

        track.appendChild(bar);
        item.appendChild(label);
        item.appendChild(track);
        item.appendChild(value);
        foodRanking.appendChild(item);
    });

    rankingNote.textContent = limit > 0 && ranking.length > limit
        ? "共 " + ranking.length + " 项，显示前 " + limit + " 项（按确认次数排序）。"
        : "共 " + ranking.length + " 项，已全部列出。";
}

function renderStatistics() {
    const ranking = buildRanking();
    var sevenDaysAgo = historyRangeStart(7);
    var thirtyDaysAgo = historyRangeStart(30);
    totalCount.textContent = state.history.length;
    uniqueCount.textContent = ranking.length;
    renderRanking(ranking, state.history.length);

    var recentSeven = state.history.filter(function(item) {
        return new Date(item.selectedAt) >= sevenDaysAgo;
    }).length;
    var recentThirty = state.history.filter(function(item) {
        return new Date(item.selectedAt) >= thirtyDaysAgo;
    }).length;
    trendSummary.textContent = "近 7 天：" + recentSeven + " 次　|　近 30 天：" + recentThirty + " 次";
}

function renderAll() {
    if (state.loadFailed) {
        renderUnavailableStates();
        return;
    }
    renderFoodChoices();
    renderFoodSearchResults();
    renderHistory();
    renderStatistics();
    renderHome();
    renderOverview();
}

async function editHistoryItem(id) {
    var item = state.history.find(function(historyItem) {
        return historyItem.id === id;
    });
    var historyItemElement = Array.from(foodHistoryList.children).find(function(element) {
        return element.dataset.id === id;
    });

    if (!item || !item.editable || !historyItemElement) {
        return;
    }

    var input = document.createElement("input");
    var timeInput = document.createElement("input");
    var saveButton = document.createElement("button");
    var cancelButton = document.createElement("button");
    var editor = document.createElement("span");
    var originalTimeValue = toLocalDateTimeValue(item.selectedAt);

    input.type = "text";
    input.value = item.food;
    const fields = [input];
    const structured = Array.isArray(item.items);
    if (structured && item.items.length) {
        for (const dish of item.items.slice(1)) {
            const field = document.createElement("input");
            field.value = dish.name;
            fields.push(field);
        }
        fields.forEach((field, index) => field.setAttribute("aria-label", "菜品 " + (index + 1)));
        const spot = document.createElement("input");
        spot.value = item.spotNameSnapshot;
        spot.placeholder = "店名";
        spot.setAttribute("aria-label", "历史店名");
        fields.push(spot);
    } else {
        input.setAttribute("aria-label", "历史店名");
    }
    timeInput.type = "datetime-local";
    timeInput.value = originalTimeValue;
    timeInput.setAttribute("aria-label", "选择时间");
    saveButton.type = "button";
    saveButton.textContent = "保存";
    cancelButton.type = "button";
    cancelButton.textContent = "取消";
    editor.classList.add("history-editor");
    fields.forEach(field => editor.appendChild(field));
    editor.appendChild(timeInput);
    editor.appendChild(saveButton);
    editor.appendChild(cancelButton);
    historyItemElement.replaceChildren(editor);
    input.focus();

    saveButton.addEventListener("click", async function() {
        var updatedFood = normalizeFoodName(input.value);
        if (!updatedFood) {
            setStatus("食物名称不能为空", "error");
            input.focus();
            return;
        }
        // 没动时间就直接回传存的原值：datetime-local 只到分钟，重算会截掉秒和毫秒；
        // 夏令时回拨那天，同一个本地字符串还可能被解析成另一个瞬间。
        var updatedTime = timeInput.value === originalTimeValue
            ? item.selectedAt
            : fromLocalDateTimeValue(timeInput.value);
        if (!updatedTime) {
            setStatus("请选择有效的日期和时间", "error");
            timeInput.focus();
            return;
        }
        saveButton.disabled = true;
        var outcome = await runAction(function() {
            const names = structured ? {
                spotNameSnapshot: fields[fields.length - 1].value,
                items: item.items.map((dish, index) => ({ dishId: dish.dishId, name: fields[index].value }))
            } : undefined;
            return AppApi.updateHistory(id, updatedFood, updatedTime, item.shopId, names);
        }, "历史记录已更新");
        if (outcome.ok && outcome.refreshed) {
            return; // 成功且已刷新，整行会被 renderAll 重建
        }
        // 失败时保留输入框和用户已经输入的内容；
        // 写成功但刷新失败时也要恢复按钮，否则它会永久禁用。
        saveButton.disabled = false;
        if (!outcome.ok) {
            input.focus();
        }
    });

    [...fields, timeInput].forEach(function(field) {
        field.addEventListener("keydown", function(event) {
            if (event.key === "Enter") {
                event.preventDefault();
                saveButton.click();
            } else if (event.key === "Escape") {
                event.preventDefault();
                renderHistory();
            }
        });
    });

    cancelButton.addEventListener("click", renderHistory);
}

async function deleteHistoryItem(id, button) {
    // 单条删除没有快照，删掉就找不回来了，所以必须二次确认。
    if (!window.confirm("删除这条历史记录？此操作无法撤销。")) {
        return;
    }
    button.disabled = true;
    var outcome = await runAction(function() {
        return AppApi.deleteHistory(id);
    }, "历史记录已删除");
    if (!outcome.ok) {
        button.disabled = false;
        return;
    }
    if (!outcome.refreshed) {
        // 记录确实已经删掉，只是列表没刷新成功：
        // 本地同步一次，别留下"删不掉又删不动"的僵尸行。
        state.history = state.history.filter(function(item) {
            return item.id !== id;
        });
        renderAll();
    }
}

async function addFoodChoice() {
    var normalizedValue = normalizeFoodName(foodChoiceInput.value);
    setChoiceFormError("");

    if (!normalizedValue) {
        setChoiceFormError("输入内容不能为空");
        return;
    }

    addFoodChoiceBtn.disabled = true;
    var outcome = await runAction(function() {
        return AppApi.addChoice(normalizedValue);
    }, "店铺已添加", setChoiceFormError);
    addFoodChoiceBtn.disabled = false;
    if (outcome.ok) {
        foodChoiceInput.value = "";
        // 新店铺排在列表最后，长列表里很容易找不到；直接把它的编辑器打开。
        // POST 的响应里带 id，所以不依赖"刷新后重新查一遍"。
        // 注意 runAction 内部已经重渲染过了，改完展开状态必须自己再渲染一次。
        var created = outcome.value && outcome.value.choice;
        if (created && created.id !== undefined && created.id !== null) {
            state.expandedChoices[choiceKey(created)] = true;
            // 筛选词可能正好不匹配新加的这一项，那样它加完就"消失"了：
            // 把筛选彻底清掉（输入框里的词也一起清），让用户看得见刚加的东西。
            if (state.choiceFilter
                && !visibleChoices().some(function(choice) { return choice.id === created.id; })) {
                state.choiceFilter = "";
                choiceFilterInput.value = "";
            }
            shopFilter = "all";
            resetShopFacets();
            selectTab("shop-filters", shopFilter);
            byId("add-shop").hidden = true;
            renderFoodChoices();
            revealChoice(created.id);
            openShop(created.id);
        }
    }
}

async function addChoiceMeta(choice, kind, input) {
    var config = META_CONFIG[kind];
    var value = normalizeFoodName(input.value);
    setChoiceFormError("");

    if (!value) {
        setChoiceFormError(config.label + "不能为空");
        return;
    }

    state.focusMeta = { choiceId: choice.id, kind: kind };
    // 提交前先把草稿清掉：runAction 内部的重渲染会拿草稿回填输入框，
    // 留着的话刚提交的内容会被重新填回输入框里。
    var draftKey = metaDraftKey(choice, kind);
    setMetaDraft(draftKey, "");
    var outcome = await runAction(function() {
        return kind === "aliases"
            ? AppApi.addChoiceAlias(choice.id, value)
            : kind === "locations"
                ? AppApi.addChoiceLocation(choice.id, value)
                : AppApi.addChoiceTag(choice.id, value);
    }, config.label + "已添加", setChoiceFormError);
    if (!outcome.ok) {
        // 失败时列表没重渲染，输入框里还是用户打的内容；把草稿放回去，
        // 免得之后因为别的原因重渲染时把这段输入弄丢。
        setMetaDraft(draftKey, input.value);
    }
    // 只有"重渲染过"才算用掉了这次焦点请求。写成功但列表没刷新成功时
    // 这个标记会一直留着，下一次因为别的原因重渲染（比如在筛选框里打字）
    // 就会突然把光标塞进这个输入框。
    if (!outcome.ok || !outcome.refreshed) {
        state.focusMeta = null;
    }
}

async function removeChoiceMeta(choiceId, kind, metaId, button) {
    var config = META_CONFIG[kind];
    // 防重复点击：双击会连发两次请求。
    button.disabled = true;
    var outcome = await runAction(function() {
        return kind === "aliases"
            ? AppApi.deleteChoiceAlias(choiceId, metaId)
            : kind === "locations"
                ? AppApi.deleteChoiceLocation(choiceId, metaId)
                : AppApi.deleteChoiceTag(choiceId, metaId);
    }, config.label + "已删除", setChoiceFormError);
    if (!outcome.ok) {
        // 没删成就必须把按钮放开：runAction 失败时不会重渲染，
        // 否则这个 × 会一直点不动，用户只能刷新页面。
        button.disabled = false;
    } else if (!outcome.refreshed) {
        // 服务端已经删掉了，只是列表没刷新成功：至少把这个标签块从界面上移走。
        var chip = button.closest(".meta-chip");
        if (chip) {
            chip.remove();
        }
    }
}

async function deleteFoodChoice(id, button) {
    // 防重复点击：双击会连发两次请求。
    button.disabled = true;
    var outcome = await runAction(function() {
        return AppApi.deleteChoice(id);
    }, "店铺已删除");
    if (outcome.ok) {
        history.replaceState({}, "", "#shops");
        renderRoute();
    }
    if (!outcome.ok) {
        button.disabled = false;
    }
    // 展开态和草稿不在这里清：刷新成功时 setState 会统一按"店铺还在不在"
    // 剪掉，不需要第二处再各清一遍。
    if (outcome.ok && !outcome.refreshed) {
        // 已经删掉了，只是列表没刷新成功：至少把这一行从界面上移走。
        // 删除按钮嵌在 .choice-head 里，所以要往上找到整个 li，
        // 否则别名、地点或标签那一行会留在页面上。
        var listItem = button.closest("li");
        if (listItem) {
            listItem.remove();
        }
    }
}

function selectFoodChoice(foodName) {
    state.pendingShopId = state.choices.find(shop => shop.name === foodName)?.id;
    renderHome();
    selectionActions.hidden = false;
    setFormError("");
}

function generateRandomFood() {
    setFormError("");
    const result = pickRandomChoice(state.choices, {
        location: randomFacets.location,
        kind: randomFacets.kind,
        tag: randomFacets.tag,
        dedupeBrand: randomFacets.dedupeBrand,
        excludeShopId: state.pendingShopId
    });
    if (!result.choice) {
        if (hasActiveRandomFacets()) {
            setFormError("当前筛选条件下没有可选店铺，请调整地点、类型或标签");
        } else {
            setFormError(state.choices.length
                ? "没有未归档的店铺，无法进行随机选择"
                : "没有可选的食物，无法进行随机选择");
        }
        return;
    }

    selectFoodChoice(result.choice.name);
}

async function confirmFoodChoice() {
    if (!state.pendingFoodChoice) {
        return;
    }
    confirmChoiceBtn.disabled = true;
    await openMealDialog(state.pendingShopId);
    confirmChoiceBtn.disabled = false;
}

function cancelFoodChoice() {
    state.pendingFoodChoice = null;
    state.pendingShopId = null;
    renderHome();
    selectionActions.hidden = true;
}

async function clearHistory() {
    if (state.history.length === 0) {
        return;
    }
    if (!window.confirm(APP_TEXT.clearHistoryConfirm)) {
        return;
    }

    clearHistoryBtn.disabled = true;
    var outcome = await runAction(function() {
        return AppApi.clearHistory();
    }, function(result) {
        return result && result.snapshot
            ? APP_TEXT.clearedWithSnapshot(result.snapshot)
            : APP_TEXT.clearedWithoutSnapshot;
    });
    if (outcome.ok && !outcome.refreshed) {
        // 历史确实已经清空，只是列表没刷新成功：本地同步一次，避免界面继续显示旧记录。
        state.history = [];
        renderHistory();
    }
    if (!outcome.ok || !outcome.refreshed) {
        clearHistoryBtn.disabled = state.history.length === 0;
    }
}

function hideImportPreview() {
    pendingImport = null;
    pendingImportEmpty = false;
    importPreview.hidden = true;
    importSummary.textContent = "";
    mergeImportBtn.disabled = false;
    replaceImportBtn.disabled = false;
}

function showImportPreview(result) {
    pendingImport = result.payload;
    var summary = result.preview.summary;
    var isV2 = pendingImport.schemaVersion === 2;
    pendingImportEmpty = summary.choiceCount === 0 && summary.historyCount === 0;
    mergeImportBtn.disabled = false;
    replaceImportBtn.disabled = pendingImportEmpty;
    var backupLine = "备份内容：" + [
        "店铺 " + summary.choiceCount + " 家（与本机同名 " + summary.existingChoiceCount
            + " 家；含别名 " + summary.aliasCount + " 条、地点 " + summary.locationCount
            + " 条、标签 " + summary.tagCount + " 条）",
        isV2
            ? "不含菜品（v2 旧版备份）"
            : "菜品 " + summary.dishCount + " 道、文字评价 " + summary.commentCount + " 条",
        "历史 " + summary.historyCount + " 条（ID 冲突 " + summary.historyIdConflictCount + " 条）",
        "无效项 " + summary.invalidCount + " 条，文件内重复 " + summary.duplicateCount + " 条"
    ].join("；");
    var mergeParts = ["仅合并新增店铺/别名/地点/标签与不重复 ID 的历史"];
    if (!isV2) {
        mergeParts.push("菜品冲突 " + summary.dishConflicts + " 道（保留本地）");
    }
    var mergeLine = "合并导入：" + mergeParts.join("；");
    var replaceParts = [];
    if (summary.choiceCount === 0 && summary.historyCount === 0) {
        replaceParts.push("空备份不会覆盖本机数据");
    } else {
        replaceParts.push(summary.backupExportedAt
            ? "备份导出时间 " + formatHistoryDate(summary.backupExportedAt)
            : "备份不含导出时间");
        if (summary.localLatestHistoryAt) {
            replaceParts.push("本机最新历史 " + formatHistoryDate(summary.localLatestHistoryAt));
        }
        if (summary.replaceRemovedChoiceCount === 0 && summary.replaceRemovedHistoryCount === 0) {
            replaceParts.push("不会移除本机现有店铺或历史");
        } else {
            var removed = [];
            if (summary.replaceRemovedChoiceCount > 0) {
                removed.push(summary.replaceRemovedChoiceCount + " 家店");
            }
            if (summary.replaceRemovedHistoryCount > 0) {
                var historyLoss = summary.replaceRemovedHistoryCount + " 条历史";
                if (summary.replaceNewerHistoryCount > 0) {
                    historyLoss += "（其中 " + summary.replaceNewerHistoryCount + " 条晚于备份导出时间）";
                }
                removed.push(historyLoss);
            }
            replaceParts.push("会移除本机 " + removed.join("、"));
        }
        if (isV2) {
            replaceParts.push("旧版备份不含菜品，会移除本机 " + summary.localDishCount + " 道菜");
        }
    }
    var replaceLine = "覆盖导入：" + replaceParts.join("；");
    var previewLines = [backupLine, mergeLine, replaceLine];
    if (Array.isArray(summary.migrationWarnings) && summary.migrationWarnings.length > 0) {
        previewLines.push("迁移提示：" + summary.migrationWarnings.length + " 条（" + summary.migrationWarnings.join("；") + "）");
    }
    importSummary.textContent = previewLines.join("。");
    importPreview.hidden = false;
}

async function handleImportFile() {
    hideImportPreview();
    if (!importFileInput.files || !importFileInput.files[0]) {
        return;
    }

    try {
        var result = await AppApi.previewImport(importFileInput.files[0]);
        showImportPreview(result);
        setStatus("备份校验完成，请选择导入方式", "success");
    } catch (error) {
        setStatus(error.message, "error");
    } finally {
        // 校验完成后也清空，确保同名备份修改后再次选择仍会触发 change。
        importFileInput.value = "";
    }
}

function importSummaryMessage(mode, summary, schemaVersion) {
    var parts = [mode === "replace" ? "数据已覆盖导入" : "数据已合并导入"];
    parts.push("店铺 " + summary.choiceCount + " 条");
    if (schemaVersion === 2) {
        parts.push("未包含菜品");
    } else if (mode === "replace") {
        parts.push("导入菜品 " + summary.insertedDishes + " 道");
    } else {
        parts.push("新增菜品 " + summary.insertedDishes + " 道，保留本地冲突 " + summary.dishConflicts + " 道");
    }
    parts.push("历史 " + summary.historyCount + " 条");
    if (summary.insertedAliasCount || summary.insertedLocationCount || summary.insertedTagCount) {
        parts.push("别名 " + summary.insertedAliasCount + " 条、地点 " + summary.insertedLocationCount
            + " 条、标签 " + summary.insertedTagCount + " 条");
    }
    if (summary.skippedMetaCount) {
        parts.push("跳过已存在或超出上限的别名/地点/标签 " + summary.skippedMetaCount + " 条");
    }
    if (summary.skippedConflictCount) {
        parts.push("跳过 ID 冲突 " + summary.skippedConflictCount + " 条");
    }
    if (summary.invalidCount) {
        parts.push("忽略无效项 " + summary.invalidCount + " 条");
    }
    if (Array.isArray(summary.migrationWarnings) && summary.migrationWarnings.length > 0) {
        parts.push("迁移提示 " + summary.migrationWarnings.length + " 条");
    }
    if (summary.snapshot) {
        parts.push("覆盖前的数据可在本地快照中恢复");
    } else if (mode === "replace") {
        parts.push(APP_TEXT.replaceWarning);
    }
    return parts.join("；");
}

async function applyPendingImport(mode) {
    if (!pendingImport) {
        return;
    }
    if (mode === "replace" && pendingImportEmpty) {
        setStatus("备份中没有数据，已阻止覆盖导入", "error");
        return;
    }
    if (mode === "replace" && !window.confirm("覆盖导入会替换本机全部店铺、菜品评价和历史记录，确定继续吗？")) {
        return;
    }

    var schemaVersion = pendingImport.schemaVersion;
    var emptyBackup = pendingImportEmpty;
    mergeImportBtn.disabled = true;
    replaceImportBtn.disabled = true;
    try {
        var result = await AppApi.applyImport(pendingImport, mode);
    } catch (error) {
        mergeImportBtn.disabled = false;
        replaceImportBtn.disabled = emptyBackup;
        setStatus(error.message, "error");
        return;
    }

    // 导入接口已经返回最新状态，不需要再请求一次 /api/state。
    resetAfterRestore(result.state);
    setStatus(importSummaryMessage(mode, result.summary, schemaVersion), "success");
}

function triggerDownload(blob, filename) {
    var url = URL.createObjectURL(blob);
    var link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();

    // revoke 必须等一会儿再调：手机上（尤其装到主屏之后）点击会把下载交给
    // 另一个进程，紧接着 revoke 会让它拿到一个已经失效的 URL，表现为
    // "点了导出没反应"或者下载一个 0 字节的文件。桌面浏览器不等也常常没事，
    // 所以这个坑只在手机上出现。这个 URL 指向内存里的 Blob，等一分钟不算什么。
    //
    // 判断一下有没有定时器：极简 DOM 桩里没有 setTimeout，缺了就干脆不 revoke。
    // 少 revoke 只是多占一点内存，revoke 太早会让用户的备份下载不出来，
    // 两害相权取轻。
    if (typeof setTimeout === "function") {
        setTimeout(function() {
            URL.revokeObjectURL(url);
        }, 60000);
    }
}

function bindEvents() {
    navButtons.forEach(function(button) {
        button.addEventListener("click", function() {
            navigate(Object.keys(routes).find(key => routes[key] === button.dataset.view));
        });
    });

    rankingFilters.forEach(function(button) {
        button.addEventListener("click", function() {
            state.rankingLimit = Number(button.dataset.limit);
            renderStatistics();
        });
    });

    historyFilterButtons.forEach(function(button) {
        button.addEventListener("click", function() {
            // 加载失败时列表已被错误文案占住，别让筛选把它覆盖掉。
            if (state.loadFailed) {
                return;
            }
            state.historyDays = Number(button.dataset.days);
            state.historyShown = HISTORY_BATCH;
            renderHistory();
        });
    });

    historyMoreBtn.addEventListener("click", function() {
        if (state.loadFailed) {
            return;
        }
        state.historyShown += HISTORY_BATCH;
        renderHistory();
    });

    randomChoiceBtn.addEventListener("click", generateRandomFood);
    retryLoadBtn.addEventListener("click", async function() {
        setStatus("正在重新加载…", "info");
        if (await loadState()) {
            renderRoute();
            setStatus(APP_TEXT.reconnected, "success");
        }
    });
    foodSearchInput.addEventListener("input", renderFoodSearchResults);
    choiceFilterInput.addEventListener("input", function() {
        state.choiceFilter = normalizeFoodName(choiceFilterInput.value);
        renderFoodChoices();
    });
    addFoodChoiceBtn.addEventListener("click", addFoodChoice);
    foodChoiceInput.addEventListener("keydown", function(event) {
        if (event.key === "Enter") {
            event.preventDefault();
            addFoodChoice();
        }
    });
    confirmChoiceBtn.addEventListener("click", confirmFoodChoice);
    cancelChoiceBtn.addEventListener("click", cancelFoodChoice);
    clearHistoryBtn.addEventListener("click", clearHistory);
    exportDataBtn.addEventListener("click", async function() {
        exportDataBtn.disabled = true;
        try {
            // api.js 只负责取数据，触发下载这种 DOM 操作留在这一层。
            var file = await AppApi.fetchExport();
            if (window.AppFiles && typeof window.AppFiles.saveExport === "function") {
                // APK 用系统保存窗口，必须等文件写入成功才提示导出完成。
                await window.AppFiles.saveExport(file.blob, file.filename);
            } else {
                triggerDownload(file.blob, file.filename);
            }
            setStatus("数据已导出", "success");
        } catch (error) {
            setStatus(error.message, "error");
        } finally {
            exportDataBtn.disabled = false;
        }
    });
    // 文件输入框视觉上隐藏，由真按钮代为触发；键盘用户直接和按钮交互。
    importDataBtn.addEventListener("click", function() {
        importFileInput.click();
    });
    importFileInput.addEventListener("change", handleImportFile);
    mergeImportBtn.addEventListener("click", function() {
        applyPendingImport("merge");
    });
    replaceImportBtn.addEventListener("click", function() {
        applyPendingImport("replace");
    });
}

async function initializeApp() {
    bindViews();
    bindEvents();
    if (await loadState()) renderRoute();
}

initializeApp().catch(function(error) {
    // 兜底：任何未被处理的启动异常都要让用户看到，而不是白屏。
    state.loadFailed = true;
    try {
        renderAll();
    } catch (renderError) {
        // 渲染本身失败时无能为力，至少保证下面的状态提示能显示。
    }
    setStatus("应用启动失败：" + error.message, "error");
});
