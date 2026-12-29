"use strict";

// 页面只保存筛选条件与当前店铺 ID。每次写入后从统一状态重新读取。
const byId = id => document.getElementById(id);
let activeShop = null;
let shopFilter = "all";
let dishFilter = "all";
let editingDish;
let originalDish;
let shopMetaDraft = null;
let shopMetaSaving = false;
let mergeDraft = null;
let mergeSaving = false;
let splitDraft = null;
let splitSaving = false;
let dishSaving = false;

const shopFacets = { kind: "", location: "", brand: "", tag: "", groupByBrand: false };
const randomFacets = { location: "", kind: "", tag: "", dedupeBrand: true };
const expandedBrands = {};

const ratingLabels = {good:"好吃", neutral:"一般", bad:"不好吃", unrated:"未评价"};
const kindLabels = {shop:"门店", canteen:"食堂", stall:"档口", convenience:"便利店", meal_prep:"代餐"};
const routes = {home: "home-view", shops: "choices-view", records: "history-view", settings: "settings-view"};

function brandKey(shop) {
    return typeof shop?.brand === "string" && shop.brand.trim()
        ? AppValidation.foldedKey(shop.brand)
        : "";
}

function hasActiveShopFacets() {
    return Boolean(shopFacets.kind || shopFacets.location || shopFacets.brand || shopFacets.tag);
}

function hasActiveRandomFacets() {
    return Boolean(randomFacets.location || randomFacets.kind || randomFacets.tag);
}

function resetShopFacets() {
    shopFacets.kind = "";
    shopFacets.location = "";
    shopFacets.brand = "";
    shopFacets.tag = "";
}

function collectFacetValues(choices) {
    const locMap = new Map();
    const tagMap = new Map();
    const brandMap = new Map();
    let unbrandedCount = 0;

    for (const shop of choices) {
        const seenLoc = new Set();
        for (const item of shop.locations || []) {
            const val = metaValue(item, "location");
            if (!val) continue;
            const key = AppValidation.foldedKey(val);
            if (!locMap.has(key)) locMap.set(key, { key, label: val, count: 0 });
            if (!seenLoc.has(key)) {
                seenLoc.add(key);
                locMap.get(key).count += 1;
            }
        }
        const seenTag = new Set();
        for (const item of shop.tags || []) {
            const val = metaValue(item, "tag");
            if (!val) continue;
            const key = AppValidation.foldedKey(val);
            if (!tagMap.has(key)) tagMap.set(key, { key, label: val, count: 0 });
            if (!seenTag.has(key)) {
                seenTag.add(key);
                tagMap.get(key).count += 1;
            }
        }
        const bKey = brandKey(shop);
        if (bKey) {
            if (!brandMap.has(bKey)) brandMap.set(bKey, { key: bKey, label: shop.brand, count: 0 });
            brandMap.get(bKey).count += 1;
        } else {
            unbrandedCount += 1;
        }
    }
    const sortByLabel = (a, b) => a.label.localeCompare(b.label, "zh-CN");
    return {
        locations: [...locMap.values()].sort(sortByLabel),
        brands: [...brandMap.values()].sort(sortByLabel),
        tags: [...tagMap.values()].sort(sortByLabel),
        unbrandedCount
    };
}

function matchesShopFacets(shop, facets) {
    if (facets.kind && (shop.kind || "shop") !== facets.kind) return false;
    if (facets.location) {
        const found = (shop.locations || []).some(item => {
            const val = metaValue(item, "location");
            return val && AppValidation.foldedKey(val) === facets.location;
        });
        if (!found) return false;
    }
    if (facets.brand) {
        if (facets.brand === "__none__") {
            if (brandKey(shop)) return false;
        } else if (brandKey(shop) !== facets.brand) {
            return false;
        }
    }
    if (facets.tag) {
        const found = (shop.tags || []).some(item => {
            const val = metaValue(item, "tag");
            return val && AppValidation.foldedKey(val) === facets.tag;
        });
        if (!found) return false;
    }
    return true;
}

function activeFacetSummary() {
    const parts = [];
    if (shopFacets.kind) parts.push("类型：" + shopKindLabel(shopFacets.kind));
    if (shopFacets.location) {
        const found = collectFacetValues(state.choices).locations.find(o => o.key === shopFacets.location);
        parts.push("地点：" + (found ? found.label : shopFacets.location));
    }
    if (shopFacets.brand) {
        if (shopFacets.brand === "__none__") {
            parts.push("品牌：未设品牌");
        } else {
            const found = collectFacetValues(state.choices).brands.find(o => o.key === shopFacets.brand);
            parts.push("品牌：" + (found ? found.label : shopFacets.brand));
        }
    }
    if (shopFacets.tag) {
        const found = collectFacetValues(state.choices).tags.find(o => o.key === shopFacets.tag);
        parts.push("标签：" + (found ? found.label : shopFacets.tag));
    }
    return parts.join(" · ");
}

function groupChoicesByBrand(choices) {
    const groups = [];
    const byKey = new Map();
    for (const shop of choices) {
        const bKey = brandKey(shop);
        if (!bKey) {
            groups.push({ key: "shop:" + shop.id, brand: null, shops: [shop] });
            continue;
        }
        if (!byKey.has(bKey)) {
            const group = { key: "brand:" + bKey, brand: shop.brand, shops: [] };
            byKey.set(bKey, group);
            groups.push(group);
        }
        byKey.get(bKey).shops.push(shop);
    }
    return groups;
}

function buildRandomGroups(eligible, dedupeBrand) {
    const groups = [];
    const byKey = new Map();
    for (const shop of eligible) {
        const bKey = dedupeBrand ? brandKey(shop) : "";
        const key = bKey ? "brand:" + bKey : "shop:" + shop.id;
        if (!byKey.has(key)) {
            const group = { key, brand: bKey ? shop.brand : null, shops: [] };
            byKey.set(key, group);
            groups.push(group);
        }
        byKey.get(key).shops.push(shop);
    }
    return groups;
}

function pickRandomChoice(choices, options, rng) {
    const opts = options || {};
    const randomFn = typeof rng === "function" ? rng : Math.random;
    const eligible = choices.filter(shop => !shop.archived && matchesShopFacets(shop, opts));
    if (!eligible.length) {
        return { choice: null, eligibleCount: 0, groupCount: 0, brandPeerCount: 0 };
    }
    const dedupe = opts.dedupeBrand !== false;
    const groups = buildRandomGroups(eligible, dedupe);
    const excludeId = opts.excludeShopId;
    const excludeGroup = excludeId != null
        ? groups.find(group => group.shops.some(shop => shop.id === excludeId))
        : null;
    const groupPool = groups.length > 1 && excludeGroup
        ? groups.filter(group => group !== excludeGroup)
        : groups;
    const pickedGroup = groupPool[Math.floor(randomFn() * groupPool.length)];
    const branchPool = pickedGroup.shops.length > 1 && excludeId != null
        ? pickedGroup.shops.filter(shop => shop.id !== excludeId)
        : pickedGroup.shops;
    const choice = branchPool[Math.floor(randomFn() * branchPool.length)];
    return {
        choice,
        eligibleCount: eligible.length,
        groupCount: groups.length,
        brandPeerCount: pickedGroup.shops.length
    };
}

function syncSelectOptions(select, options, value, keepUnknownLabel) {
    const items = options.slice();
    if (value && keepUnknownLabel && !items.some(item => item.value === value)) {
        items.push({ value, label: keepUnknownLabel });
    }
    const sig = items.map(item => item.value + "\0" + item.label).join("\n");
    if (select.dataset.optionSig !== sig) {
        select.replaceChildren();
        for (const item of items) {
            const opt = node("option", item.label);
            opt.value = item.value;
            select.appendChild(opt);
        }
        select.dataset.optionSig = sig;
    }
    select.value = value;
}

function refreshBrandSuggestions() {
    const datalist = byId("brand-suggestions");
    const brands = collectFacetValues(state.choices).brands;
    datalist.replaceChildren();
    for (const brand of brands) {
        const opt = node("option", brand.label);
        opt.value = brand.label;
        datalist.appendChild(opt);
    }
}

function renderShopFacetControls(pool) {
    const facets = collectFacetValues(pool);
    const kindOptions = [
        { value: "", label: "全部类型" },
        ...Object.keys(kindLabels).map(key => ({ value: key, label: kindLabels[key] }))
    ];
    const locOptions = [
        { value: "", label: "全部地点" },
        ...facets.locations.map(item => ({
            value: item.key,
            label: item.count > 1 ? item.label + "（" + item.count + "）" : item.label
        }))
    ];
    const brandOptions = [{ value: "", label: "全部品牌" }];
    for (const item of facets.brands) {
        brandOptions.push({
            value: item.key,
            label: item.count > 1 ? item.label + "（" + item.count + "）" : item.label
        });
    }
    if (facets.unbrandedCount && facets.brands.length) {
        brandOptions.push({ value: "__none__", label: "未设品牌（" + facets.unbrandedCount + "）" });
    }
    const tagOptions = [
        { value: "", label: "全部标签" },
        ...facets.tags.map(item => ({
            value: item.key,
            label: item.count > 1 ? item.label + "（" + item.count + "）" : item.label
        }))
    ];

    syncSelectOptions(byId("filter-kind"), kindOptions, shopFacets.kind);
    syncSelectOptions(byId("filter-location"), locOptions, shopFacets.location, shopFacets.location);
    syncSelectOptions(
        byId("filter-brand"),
        brandOptions,
        shopFacets.brand,
        shopFacets.brand === "__none__" ? "未设品牌" : shopFacets.brand
    );
    syncSelectOptions(byId("filter-tag"), tagOptions, shopFacets.tag, shopFacets.tag);
    byId("group-by-brand").checked = shopFacets.groupByBrand;
    byId("clear-shop-facets").hidden = !hasActiveShopFacets();
}

function renderRandomFilters() {
    const active = activeChoices();
    const facets = collectFacetValues(active);
    if (randomFacets.location && !facets.locations.some(item => item.key === randomFacets.location)) {
        randomFacets.location = "";
    }
    if (randomFacets.tag && !facets.tags.some(item => item.key === randomFacets.tag)) {
        randomFacets.tag = "";
    }
    const locOptions = [
        { value: "", label: "全部地点" },
        ...facets.locations.map(item => ({ value: item.key, label: item.label }))
    ];
    const kindOptions = [
        { value: "", label: "全部类型" },
        ...Object.keys(kindLabels).map(key => ({ value: key, label: kindLabels[key] }))
    ];
    const tagOptions = [
        { value: "", label: "全部标签" },
        ...facets.tags.map(item => ({ value: item.key, label: item.label }))
    ];
    syncSelectOptions(byId("random-location"), locOptions, randomFacets.location);
    syncSelectOptions(byId("random-kind"), kindOptions, randomFacets.kind);
    syncSelectOptions(byId("random-tag"), tagOptions, randomFacets.tag);
    byId("random-dedupe-brand").checked = randomFacets.dedupeBrand;
}

function activeChoices() {
    return state.choices.filter(shop => !shop.archived);
}

function activeDishes(shop) {
    return (shop?.dishes || []).filter(dish => !dish.archived);
}

function childShops(shopId) {
    return state.choices.filter(shop => shop.parentId === shopId);
}

function descendantIds(shopId) {
    const descendants = new Set();
    const queue = [shopId];
    while (queue.length) {
        const current = queue.shift();
        for (const shop of state.choices) {
            if (shop.parentId === current && !descendants.has(shop.id) && shop.id !== shopId) {
                descendants.add(shop.id);
                queue.push(shop.id);
            }
        }
    }
    return descendants;
}

function shopKindLabel(kind) {
    return kindLabels[kind] || kindLabels.shop;
}

function shopOptionLabel(shop) {
    const parts = [shopKindLabel(shop.kind)];
    const locs = (shop.locations || []).map(item => metaValue(item, "location")).filter(Boolean);
    if (locs.length) parts.push(locs.join("/"));
    if (shop.archived) parts.push("已归档");
    return shop.name + "（" + parts.join(" · ") + "）";
}

function dishSummaryForList(dishes) {
    const active = (dishes || []).filter(d => !d.archived);
    const archivedCount = (dishes || []).length - active.length;
    if (!active.length) {
        return (archivedCount ? "已归档菜 " + archivedCount : "未记录") + "  ›";
    }
    const good = active.filter(d => d.rating === "good").length;
    const bad = active.filter(d => d.rating === "bad").length;
    const neutral = active.filter(d => d.rating === "neutral").length;
    const unrated = active.filter(d => d.rating === "unrated").length;
    let text = "好吃 " + good + "  /  不好吃 " + bad;
    if (neutral) text += "  /  一般 " + neutral;
    if (unrated) text += "  /  未评价 " + unrated;
    if (archivedCount) text += "  · 归档 " + archivedCount;
    return text + "  ›";
}

function dishSummaryText(shop) {
    return dishSummaryForList(shop.dishes);
}

function renderBrandGroupRow(group) {
    const li = node("li", "", "brand-group");
    const isExpanded = Boolean(state.choiceFilter) || Boolean(expandedBrands[group.key]);
    const locMap = new Map();
    const allDishes = [];
    let archivedCount = 0;
    for (const shop of group.shops) {
        if (shop.archived) archivedCount += 1;
        for (const loc of shop.locations || []) {
            const val = metaValue(loc, "location");
            if (val) locMap.set(AppValidation.foldedKey(val), val);
        }
        for (const dish of shop.dishes || []) allDishes.push(dish);
    }

    const head = action("", () => {
        expandedBrands[group.key] = !isExpanded;
        renderFoodChoices();
    }, "brand-group-head");
    head.setAttribute("aria-expanded", String(isExpanded));

    const info = node("span", "");
    info.appendChild(node("strong", group.brand));
    const badge = node("span", group.shops.length + " 家分店", "badge");
    badge.classList.add("badge-brand");
    info.appendChild(badge);
    if (archivedCount) {
        const archivedBadge = node("span", "含归档 " + archivedCount, "badge");
        archivedBadge.classList.add("badge-archived");
        info.appendChild(archivedBadge);
    }
    const locs = [...locMap.values()].join("、");
    if (locs) info.appendChild(node("small", locs));
    head.appendChild(info);
    head.appendChild(node("small", dishSummaryForList(allDishes).replace("  ›", "") + (isExpanded ? "  ▾" : "  ▸")));
    li.appendChild(head);

    if (isExpanded) {
        const sub = node("ul", "", "brand-group-branches");
        for (const shop of group.shops) sub.appendChild(renderShopRow(shop));
        li.appendChild(sub);
    }
    return li;
}

function parseMetaInputList(raw) {
    const tokens = String(raw || "").split(/[,，、\n]+/).map(part => part.trim()).filter(Boolean);
    const values = [];
    const seen = new Set();
    for (const token of tokens) {
        const value = AppValidation.normalizeFood(token);
        const key = AppValidation.foldedKey(value);
        if (!seen.has(key)) {
            seen.add(key);
            values.push(value);
        }
    }
    return values;
}

function node(tag, text, style) {
    const el = document.createElement(tag);
    el.textContent = text;
    if (style) el.classList.add(style);
    return el;
}

function action(label, handler, style) {
    const button = node("button", label, style);
    button.type = "button";
    button.addEventListener("click", handler);
    return button;
}

function navigate(path) {
    const scroll = window.scrollY;
    history.replaceState({...history.state, scroll}, "");
    setStatus("");
    history.pushState({from: true}, "", "#" + path);
    renderRoute();
}

function openShop(id) {
    navigate("shops/" + id);
}

function renderRoute() {
    if (state.loadFailed) return;
    const [route, id] = (window.location.hash || "#home").slice(1).split("/");
    const view = Object.hasOwn(routes, route) ? routes[route] : routes.home;
    activeShop = route === "shops" && findChoice(id) ? Number(id) : null;
    dishFilter = "all";
    showView(view);
    if (view === routes.shops) {
        renderFoodChoices();
        byId("display-food-choice").querySelector('[aria-current="true"]')?.scrollIntoView({block: "nearest"});
    }
    if (view === routes.settings) renderSnapshots();
    if (activeShop) byId("shop-back").focus({preventScroll: true});
    window.scrollTo?.(0, window.history?.state?.scroll || 0);
}

function matchedDishes(shop, keyword) {
    if (!keyword) return "";
    return (shop.dishes || []).filter(d => AppSearch.searchChoices([d], keyword).matches.length)
        .map(d => d.archived ? d.name + "（已归档）" : d.name).join("、");
}

function renderShopRow(shop) {
    const row = node("li", "");
    row.dataset.id = shop.id;
    const button = action("", () => openShop(shop.id), "shop");
    if (shop.archived) button.classList.add("is-archived");
    if (shop.id === activeShop) button.setAttribute("aria-current", "true");
    const info = node("span", "");
    const title = node("strong", shop.name);
    info.appendChild(title);
    if (shop.kind && shop.kind !== "shop") {
        const kindBadge = node("span", shopKindLabel(shop.kind), "badge");
        kindBadge.classList.add("badge-kind");
        info.appendChild(kindBadge);
    }
    if (shop.archived) {
        const archivedBadge = node("span", "已归档", "badge");
        archivedBadge.classList.add("badge-archived");
        info.appendChild(archivedBadge);
    }
    const match = matchedDishes(shop, state.choiceFilter);
    const parent = shop.parentId ? findChoice(shop.parentId) : null;
    const children = childShops(shop.id);
    const metaParts = [];
    if (parent) metaParts.push("隶属 " + parent.name);
    if (shop.brand) metaParts.push("品牌 " + shop.brand);
    for (const loc of shop.locations || []) metaParts.push(metaValue(loc, "location"));
    for (const tag of shop.tags || []) metaParts.push(metaValue(tag, "tag"));
    if (children.length) metaParts.push(children.length + " 个档口");
    const meta = metaParts.join(" · ");
    if (match || meta) info.appendChild(node("small", match ? "菜品 · " + match : meta));
    button.appendChild(info);
    button.appendChild(node("small", dishSummaryText(shop)));
    row.appendChild(button);
    return row;
}

function selectTab(id, value) {
    for (const button of byId(id).children) {
        button.setAttribute("aria-pressed", String(button.dataset.value === value));
    }
}

function renderShopMetaSection(shop) {
    const container = byId("shop-meta-section");
    container.replaceChildren();
    const grid = node("div", "", "shop-meta-grid");
    const kindItem = node("span", "类型：", "shop-meta-item");
    kindItem.appendChild(node("strong", shopKindLabel(shop.kind)));
    grid.appendChild(kindItem);

    const statusItem = node("span", "状态：", "shop-meta-item");
    statusItem.appendChild(node("strong", shop.archived ? "已归档" : "使用中"));
    grid.appendChild(statusItem);

    const parent = shop.parentId ? findChoice(shop.parentId) : null;
    if (parent) {
        const parentItem = node("span", "隶属：", "shop-meta-item");
        parentItem.appendChild(action(parent.name, () => openShop(parent.id), "link"));
        grid.appendChild(parentItem);
    }
    if (shop.brand) {
        const brandItem = node("span", "品牌：", "shop-meta-item");
        brandItem.appendChild(node("strong", shop.brand));
        grid.appendChild(brandItem);
    }
    container.appendChild(grid);

    const actions = node("div", "", "shop-meta-actions");
    actions.appendChild(action("编辑属性", () => openShopMetaDialog(shop)));
    actions.appendChild(action(shop.archived ? "恢复" : "归档", () => toggleArchiveShop(shop)));
    const mergeBtn = action("合并到其他店", () => openMergeDialog(shop));
    mergeBtn.disabled = state.choices.length < 2;
    actions.appendChild(mergeBtn);
    actions.appendChild(action("拆分新店", () => openSplitDialog(shop)));
    container.appendChild(actions);
}

function renderShopChildrenSection(shop) {
    const section = byId("shop-children-section");
    const children = childShops(shop.id);
    const shouldShow = shop.kind === "canteen" || children.length > 0;
    section.hidden = !shouldShow;
    section.replaceChildren();
    if (!shouldShow) return;

    const header = node("div", "", "row");
    header.appendChild(node("h3", "下属档口（" + children.length + "）"));
    const addBtn = action("＋ 添加档口", () => {
        form.hidden = !form.hidden;
        if (!form.hidden) nameInput.focus();
    });
    header.appendChild(addBtn);
    section.appendChild(header);

    const form = node("div", "", "inline-stall-form");
    form.hidden = true;
    const nameInput = document.createElement("input");
    nameInput.type = "text";
    nameInput.placeholder = "输入档口名称";
    nameInput.setAttribute("aria-label", "档口名称");
    form.appendChild(nameInput);
    const parentLocs = (shop.locations || []).map(item => metaValue(item, "location")).filter(Boolean);
    let inheritCheckbox = null;
    if (parentLocs.length) {
        const inheritLabel = node("label", "", "sync-option");
        inheritCheckbox = document.createElement("input");
        inheritCheckbox.type = "checkbox";
        inheritCheckbox.checked = true;
        inheritLabel.appendChild(inheritCheckbox);
        inheritLabel.appendChild(node("span", "继承父级地点（" + parentLocs.join("、") + "）"));
        form.appendChild(inheritLabel);
    }
    const err = node("div", "");
    err.setAttribute("role", "alert");
    form.appendChild(err);
    const formActions = node("div", "", "actions");
    const submitBtn = action("添加", async () => {
        submitBtn.disabled = true;
        err.textContent = "";
        const ok = await addChildStall(shop, nameInput.value, Boolean(inheritCheckbox?.checked), message => {
            err.textContent = message;
        });
        submitBtn.disabled = false;
        if (ok) {
            nameInput.value = "";
            form.hidden = true;
        }
    }, "primary");
    nameInput.addEventListener("keydown", event => {
        if (event.key === "Enter") {
            event.preventDefault();
            submitBtn.click();
        }
    });
    formActions.appendChild(action("取消", () => {
        err.textContent = "";
        form.hidden = true;
    }));
    formActions.appendChild(submitBtn);
    form.appendChild(formActions);
    section.appendChild(form);

    if (!children.length) {
        section.appendChild(node("p", "暂无下属档口，可点「＋ 添加档口」挂在此处。", "empty"));
        return;
    }
    const list = node("ul", "", "shop-children-list");
    for (const child of children) {
        const li = node("li", "");
        const button = action("", () => openShop(child.id), "child-stall-row");
        if (child.archived) button.classList.add("is-archived");
        const left = node("span", "");
        left.appendChild(node("strong", child.name));
        if (child.archived) {
            const badge = node("span", "已归档", "badge");
            badge.classList.add("badge-archived");
            left.appendChild(badge);
        }
        button.appendChild(left);
        button.appendChild(node("small", dishSummaryText(child)));
        li.appendChild(button);
        list.appendChild(li);
    }
    section.appendChild(list);
}

function renderDetail() {
    const shop = findChoice(activeShop);
    byId("detail").hidden = !shop;
    byId("choices-view").classList.toggle("has-shop", Boolean(shop));
    byId("shop-editor").replaceChildren();
    if (!shop) return;
    byId("shop-editor").appendChild(renderShopEditor(shop));
    renderShopMetaSection(shop);
    const visits = state.history.filter(row => row.shopId === shop.id);
    const visitText = visits.length
        ? "吃过 " + visits.length + " 次 · 上次 " + formatHistoryDate(visits[0].selectedAt)
        : "还没有用餐记录";
    byId("shop-visits").textContent = shop.archived
        ? visitText + " · 已归档（不会参与随机选店）"
        : visitText;
    renderShopChildrenSection(shop);
    renderDishes(shop);
}

function renderDishes(shop) {
    const list = byId("dishes");
    list.replaceChildren();
    const labels = {all:"全部", ...ratingLabels, archived:"已归档"};
    const filtered = value => (shop.dishes || []).filter(d => {
        if (value === "archived") return Boolean(d.archived);
        if (d.archived) return false;
        return value === "all" || d.rating === value;
    });
    selectTab("dish-filters", dishFilter);
    for (const button of byId("dish-filters").children) {
        const value = button.dataset.value;
        button.textContent = labels[value] + " " + filtered(value).length;
    }
    const items = filtered(dishFilter);
    for (const dish of items) {
        const row = node("li", "");
        const button = action("", () => editDish(dish), "dish");
        if (dish.archived) button.classList.add("is-archived");
        button.appendChild(node("span", labels[dish.rating], dish.rating));
        const info = node("span", dish.name);
        if (dish.archived) {
            const badge = node("span", "已归档", "badge");
            badge.classList.add("badge-archived");
            info.appendChild(badge);
        }
        if (dish.comment) info.appendChild(node("small", dish.comment));
        button.appendChild(info);
        button.appendChild(node("span", "›"));
        row.appendChild(button);
        list.appendChild(row);
    }
    if (!list.children.length) {
        const emptyText = dishFilter === "archived"
            ? "暂无已归档菜品"
            : (activeDishes(shop).length ? "暂无此类菜品" : "记下第一道菜，下次点单时就能看到。");
        list.appendChild(node("li", emptyText, "empty"));
    }
}

function dishData() {
    return {name: byId("dish-name").value, rating: byId("dish-form").elements.rating.value, comment: byId("comment").value};
}

function checkDishName() {
    const count = Array.from(byId("dish-name").value).length;
    byId("dish-name").setCustomValidity(count > 40 ? "菜品名称不能超过 40 个字符" : "");
}

function countComment() {
    const count = Array.from(byId("comment").value).length;
    byId("counter").textContent = count + " / 200";
    byId("comment").setCustomValidity(count > 200 ? "请将评价缩短至 200 字以内" : "");
}

function historySyncOption(shopId, oldName, dishId) {
    const count = AppStore.historyForRename(state.history, shopId, oldName, dishId).length;
    const label = node("label", "");
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = count > 0;
    label.hidden = !count;
    label.appendChild(checkbox);
    label.appendChild(node("span", " 改名时同步 " + count + " 条同名历史"));
    return { label, checkbox };
}

function editDish(dish) {
    editingDish = dish;
    const sync = byId("dish-sync");
    sync.replaceChildren();
    if (dish) {
        const { label, checkbox } = historySyncOption(activeShop, dish.name, dish.id);
        checkbox.id = "sync-dish-history";
        sync.appendChild(label);
    }
    byId("dish-title").textContent = dish ? "编辑菜品" : "添加菜品";
    byId("delete-dish").hidden = !dish;
    byId("archive-dish").hidden = !dish;
    byId("archive-dish").textContent = dish?.archived ? "恢复菜品" : "归档菜品";
    byId("dish-archived-note").hidden = !dish?.archived;
    byId("dish-name").value = dish?.name || "";
    byId("dish-form").elements.rating.value = dish?.rating || "";
    byId("comment").value = dish?.comment || "";
    byId("dish-error").textContent = "";
    originalDish = JSON.stringify(dishData());
    checkDishName();
    countComment();
    byId("dish-dialog").showModal();
}

function cancelDish() {
    if (dishSaving) return;
    if (JSON.stringify(dishData()) === originalDish || window.confirm("放弃未保存的修改？")) {
        byId("dish-dialog").close();
    }
}

async function archiveDish() {
    if (!editingDish || dishSaving) return;
    if (JSON.stringify(dishData()) !== originalDish
        && !window.confirm("当前菜品有未保存的修改，继续切换归档状态？")) {
        return;
    }
    const nextArchived = !editingDish.archived;
    dishSaving = true;
    byId("save-dish").disabled = byId("delete-dish").disabled = byId("archive-dish").disabled = true;
    try {
        const result = await runAction(
            () => AppApi.setDishArchived(activeShop, editingDish.id, nextArchived),
            nextArchived ? "菜品已归档" : "菜品已恢复",
            message => { byId("dish-error").textContent = message; }
        );
        if (result.ok) {
            byId("dish-dialog").close();
            if (findChoice(activeShop)) renderDishes(findChoice(activeShop));
            byId("new-dish").focus({preventScroll:true});
        }
    } finally {
        dishSaving = false;
        byId("save-dish").disabled = byId("delete-dish").disabled = byId("archive-dish").disabled = false;
    }
}

async function writeDish(remove) {
    if (dishSaving) return;
    if (remove && !window.confirm("删除「" + editingDish.name + "」和评价？")) return;
    const data = dishData();
    const shopId = activeShop;
    dishSaving = true;
    byId("save-dish").disabled = byId("delete-dish").disabled = byId("archive-dish").disabled = true;
    try {
        const result = await runAction(() => remove
            ? AppApi.deleteDish(shopId, editingDish.id)
            : AppApi.saveDish(shopId, editingDish?.id, data, {
                updateHistory: Boolean(editingDish && data.name !== editingDish.name && byId("sync-dish-history")?.checked)
            }),
            remove ? "菜品已删除" : "菜品已保存", message => { byId("dish-error").textContent = message; });
        if (result.ok) {
            byId("dish-dialog").close();
            if (!remove && editingDish?.archived) dishFilter = "archived";
            else dishFilter = "all";
            if (findChoice(activeShop)) renderDishes(findChoice(activeShop));
            byId("new-dish").focus({preventScroll:true});
        }
    } finally {
        dishSaving = false;
        byId("save-dish").disabled = byId("delete-dish").disabled = byId("archive-dish").disabled = false;
    }
}

function populateParentSelect(select, excludeIds, selectedId) {
    select.replaceChildren();
    const noneOption = node("option", "无（顶级条目）");
    noneOption.value = "";
    select.appendChild(noneOption);
    for (const candidate of state.choices) {
        if (excludeIds.has(candidate.id)) continue;
        const opt = node("option", shopOptionLabel(candidate));
        opt.value = String(candidate.id);
        select.appendChild(opt);
    }
    select.value = selectedId ? String(selectedId) : "";
}

function openShopMetaDialog(shop) {
    if (!shop || shopMetaSaving) return;
    shopMetaDraft = { shopId: shop.id };
    refreshBrandSuggestions();
    byId("shop-meta-shop").textContent = shop.name;
    byId("shop-meta-kind").value = shop.kind || "shop";
    const excluded = descendantIds(shop.id);
    excluded.add(shop.id);
    populateParentSelect(byId("shop-meta-parent"), excluded, shop.parentId);
    byId("shop-meta-brand").value = shop.brand || "";
    byId("shop-meta-error").textContent = "";
    byId("shop-meta-dialog").showModal();
}

function cancelShopMeta() {
    if (shopMetaSaving) return;
    if (byId("shop-meta-dialog").open) byId("shop-meta-dialog").close();
    shopMetaDraft = null;
}

async function saveShopMeta() {
    if (!shopMetaDraft || shopMetaSaving) return;
    const shopId = shopMetaDraft.shopId;
    const kind = byId("shop-meta-kind").value;
    const rawParent = byId("shop-meta-parent").value;
    const rawBrand = byId("shop-meta-brand").value;
    const error = byId("shop-meta-error");
    let brand = null;
    try {
        brand = rawBrand.trim() ? AppValidation.normalizeBrand(rawBrand) : null;
    } catch (err) {
        error.textContent = err.message;
        return;
    }
    const patch = {
        kind,
        parentId: rawParent ? Number(rawParent) : null,
        brand
    };
    shopMetaSaving = true;
    const controls = ["shop-meta-kind", "shop-meta-parent", "shop-meta-brand", "save-shop-meta", "cancel-shop-meta"].map(byId);
    controls.forEach(control => { control.disabled = true; });
    error.textContent = "";
    try {
        const result = await runAction(
            () => AppApi.updateShopMeta(shopId, patch),
            "店铺属性已更新",
            message => { error.textContent = message; }
        );
        if (result.ok) {
            byId("shop-meta-dialog").close();
            shopMetaDraft = null;
        }
    } finally {
        shopMetaSaving = false;
        controls.forEach(control => { control.disabled = false; });
    }
}

async function toggleArchiveShop(shop) {
    if (!shop) return;
    const nextArchived = !shop.archived;
    if (nextArchived) {
        const activeChildren = childShops(shop.id).filter(child => !child.archived);
        if (activeChildren.length && !window.confirm(
            "「" + shop.name + "」下还有 " + activeChildren.length + " 个未归档档口。归档当前条目不会自动归档下属档口，确定继续吗？"
        )) {
            return;
        }
    }
    const result = await runAction(
        () => AppApi.setChoiceArchived(shop.id, nextArchived),
        nextArchived ? "「" + shop.name + "」已归档" : "「" + shop.name + "」已恢复"
    );
    if (result.ok && nextArchived && state.pendingShopId === shop.id) {
        cancelFoodChoice();
    }
}

async function addChildStall(parentShop, rawName, inheritLocations, onError) {
    let name;
    try {
        name = AppValidation.normalizeFood(rawName);
    } catch (error) {
        onError(error.message);
        return false;
    }
    let created;
    try {
        created = (await AppApi.addChoice(name)).choice;
    } catch (error) {
        onError(error.message);
        return false;
    }
    const warnings = [];
    try {
        await AppApi.updateShopMeta(created.id, { kind: "stall", parentId: parentShop.id });
    } catch (error) {
        warnings.push("属性设置失败：" + error.message);
    }
    if (inheritLocations) {
        for (const item of parentShop.locations || []) {
            const loc = metaValue(item, "location");
            if (!loc) continue;
            try {
                await AppApi.addChoiceLocation(created.id, loc);
            } catch (error) {
                warnings.push("地点「" + loc + "」未继承：" + error.message);
            }
        }
    }
    try {
        await refreshState();
    } catch (error) {
        setStatus("档口已添加，但列表刷新失败，请手动刷新页面", "error");
        return true;
    }
    if (warnings.length) {
        setStatus("档口已创建，但部分设置未完成：" + warnings.join("；"), "error");
    } else {
        setStatus("已添加档口「" + created.name + "」", "success");
    }
    return true;
}

function isDescendantOfShop(candidateId, ancestorId) {
    return descendantIds(ancestorId).has(candidateId);
}

function computeMergePreview(source, target) {
    const targetDishByKey = new Map((target.dishes || []).map(d => [AppValidation.foldedKey(d.name), d]));
    let movedDishCount = 0;
    let mergedDishCount = 0;
    const dishConflicts = [];
    for (const sDish of source.dishes || []) {
        const key = AppValidation.foldedKey(sDish.name);
        const tDish = targetDishByKey.get(key);
        if (!tDish) {
            movedDishCount += 1;
            continue;
        }
        mergedDishCount += 1;
        if (tDish.rating !== sDish.rating
            || (tDish.comment || "") !== (sDish.comment || "")
            || Boolean(tDish.archived) !== Boolean(sDish.archived)) {
            dishConflicts.push({
                name: tDish.name,
                sourceRating: ratingLabels[sDish.rating] || sDish.rating,
                targetRating: ratingLabels[tDish.rating] || tDish.rating
            });
        }
    }
    const metaFields = [
        ["aliases", "alias", "别名"],
        ["locations", "location", "地点"],
        ["tags", "tag", "标签"]
    ];
    const metaAdded = { aliases: 0, locations: 0, tags: 0 };
    let skippedMeta = 0;
    const overflowMeta = [];
    for (const [kind, field, label] of metaFields) {
        const existingKeys = new Set((target[kind] || []).map(item => AppValidation.foldedKey(metaValue(item, field))));
        let count = (target[kind] || []).length;
        for (const entry of source[kind] || []) {
            const value = metaValue(entry, field);
            const key = AppValidation.foldedKey(value);
            if (existingKeys.has(key)) {
                skippedMeta += 1;
                continue;
            }
            if (count >= AppValidation.MAX_CHOICE_META_ITEMS) {
                skippedMeta += 1;
                overflowMeta.push(label + "「" + value + "」");
                continue;
            }
            existingKeys.add(key);
            count += 1;
            metaAdded[kind] += 1;
        }
    }
    const movedHistoryCount = state.history.filter(row => row.shopId === source.id).length;
    const affectedSnapshotCount = AppStore.historyForRename(state.history, source.id, source.name).length;
    const reparentedChildCount = childShops(source.id).filter(child => child.id !== target.id).length;
    const targetInSourceSubtree = isDescendantOfShop(target.id, source.id);
    return {
        movedDishCount, mergedDishCount, dishConflicts,
        metaAdded, skippedMeta, overflowMeta,
        movedHistoryCount, affectedSnapshotCount,
        reparentedChildCount, targetInSourceSubtree
    };
}

function renderMergePreview() {
    const preview = byId("merge-preview");
    preview.replaceChildren();
    const source = findChoice(mergeDraft?.sourceId);
    const targetId = Number(byId("merge-target").value);
    const target = findChoice(targetId);
    const confirmBtn = byId("confirm-merge");
    const syncLabel = byId("merge-sync-label");
    const syncBox = byId("merge-sync-history");
    if (!source || !target) {
        confirmBtn.disabled = true;
        syncLabel.hidden = true;
        preview.appendChild(node("p", "请选择要合并到的目标店铺。"));
        return;
    }
    confirmBtn.disabled = false;
    const info = computeMergePreview(source, target);
    const syncKey = source.id + "->" + target.id;
    if (mergeDraft.lastTargetKey !== syncKey) {
        mergeDraft.lastTargetKey = syncKey;
        syncBox.checked = info.affectedSnapshotCount > 0;
    }
    syncLabel.hidden = !info.affectedSnapshotCount;
    byId("merge-sync-text").textContent = "同时将 " + info.affectedSnapshotCount + " 条店名快照为「" + source.name + "」的历史改为「" + target.name + "」";

    preview.appendChild(node("p", "将「" + source.name + "」合并到「" + target.name + "」，完成后删除「" + source.name + "」条目。"));
    preview.appendChild(node("p", "菜品：迁入 " + info.movedDishCount + " 道，同名合并 " + info.mergedDishCount + " 道。"));
    preview.appendChild(node("p", "历史：迁入 " + info.movedHistoryCount + " 条" + (info.affectedSnapshotCount
        ? (syncBox.checked ? "（其中 " + info.affectedSnapshotCount + " 条店名快照将改为目标店名）" : "（保留原店名快照）")
        : "") + "。"));
    preview.appendChild(node("p", "元信息：新增别名 " + info.metaAdded.aliases + "、地点 " + info.metaAdded.locations + "、标签 " + info.metaAdded.tags + "，跳过 " + info.skippedMeta + " 项。"));
    if (info.reparentedChildCount) {
        preview.appendChild(node("p", "下属档口：" + info.reparentedChildCount + " 个档口将改挂到「" + target.name + "」。"));
    }
    if (info.targetInSourceSubtree) {
        preview.appendChild(node("p", "注意：目标店位于源店下属层级中，合并时会自动上提其父级以避免循环引用。", "preview-warning"));
    }
    if (info.dishConflicts.length) {
        preview.appendChild(node("p", "菜品冲突 " + info.dishConflicts.length + " 道（将保留目标店版本）：", "preview-warning"));
        const ul = node("ul", "");
        for (const conflict of info.dishConflicts) {
            ul.appendChild(node("li", conflict.name + "（源：" + conflict.sourceRating + " / 目标：" + conflict.targetRating + "）"));
        }
        preview.appendChild(ul);
    }
    if (info.overflowMeta.length) {
        preview.appendChild(node("p", "以下元信息超出每类 " + AppValidation.MAX_CHOICE_META_ITEMS + " 项上限，将被跳过：" + info.overflowMeta.join("、"), "preview-warning"));
    }
}

function openMergeDialog(source) {
    if (!source || mergeSaving || state.choices.length < 2) return;
    mergeDraft = { sourceId: source.id, lastTargetKey: "" };
    byId("merge-source").textContent = "源店铺：" + shopOptionLabel(source);
    const select = byId("merge-target");
    select.replaceChildren();
    for (const candidate of state.choices) {
        if (candidate.id === source.id) continue;
        const opt = node("option", shopOptionLabel(candidate));
        opt.value = String(candidate.id);
        select.appendChild(opt);
    }
    if (select.children.length) select.value = select.children[0].value;
    byId("merge-error").textContent = "";
    renderMergePreview();
    byId("merge-dialog").showModal();
}

function cancelMerge() {
    if (mergeSaving) return;
    if (byId("merge-dialog").open) byId("merge-dialog").close();
    mergeDraft = null;
}

async function confirmMerge() {
    if (!mergeDraft || mergeSaving) return;
    const source = findChoice(mergeDraft.sourceId);
    const targetId = Number(byId("merge-target").value);
    const target = findChoice(targetId);
    if (!source || !target) return;
    const updateHistory = Boolean(byId("merge-sync-history").checked && !byId("merge-sync-label").hidden);
    if (!window.confirm("确定将「" + source.name + "」合并到「" + target.name + "」？操作前会自动保存快照。")) {
        return;
    }
    mergeSaving = true;
    const controls = ["merge-target", "merge-sync-history", "confirm-merge", "cancel-merge"].map(byId);
    controls.forEach(control => { control.disabled = true; });
    byId("merge-error").textContent = "";
    try {
        const result = await runAction(
            () => AppApi.mergeShops(source.id, target.id, { updateHistory }),
            outcome => {
                const r = outcome.report;
                const parts = ["已合并到「" + r.targetName + "」"];
                parts.push("迁入菜品 " + r.movedDishCount + "、合并 " + r.mergedDishCount);
                if (r.dishConflicts.length) parts.push("冲突保留目标 " + r.dishConflicts.length);
                parts.push("迁入历史 " + r.movedHistoryCount);
                if (r.reparentedChildCount) parts.push("改挂档口 " + r.reparentedChildCount);
                if (r.overflowMeta.length) parts.push("超限跳过元信息 " + r.overflowMeta.length);
                parts.push("已自动保存快照");
                return parts.join("；");
            },
            message => { byId("merge-error").textContent = message; }
        );
        if (result.ok) {
            byId("merge-dialog").close();
            mergeDraft = null;
            if (state.pendingShopId === source.id) cancelFoodChoice();
            history.replaceState({}, "", "#shops/" + target.id);
            renderRoute();
        }
    } finally {
        mergeSaving = false;
        controls.forEach(control => { control.disabled = false; });
    }
}

function renderSplitChecklists(source) {
    const locBox = byId("split-locations");
    const locBlock = byId("split-locations-block");
    locBox.replaceChildren();
    const locs = (source.locations || []).map(item => metaValue(item, "location")).filter(Boolean);
    locBlock.hidden = !locs.length;
    splitDraft.locationRows = [];
    for (const loc of locs) {
        const row = node("div", "", "checklist-item");
        const copyLabel = node("label", "");
        const copyInput = document.createElement("input");
        copyInput.type = "checkbox";
        copyLabel.appendChild(copyInput);
        copyLabel.appendChild(node("span", loc));

        const removeLabel = node("label", "");
        removeLabel.classList.add("checklist-sub");
        const removeInput = document.createElement("input");
        removeInput.type = "checkbox";
        removeInput.disabled = true;
        removeLabel.appendChild(removeInput);
        removeLabel.appendChild(node("span", "同时从源店移除"));

        copyInput.addEventListener("change", () => {
            removeInput.disabled = !copyInput.checked;
            if (!copyInput.checked) removeInput.checked = false;
            renderSplitPreview();
        });
        removeInput.addEventListener("change", renderSplitPreview);
        row.appendChild(copyLabel);
        row.appendChild(removeLabel);
        locBox.appendChild(row);
        splitDraft.locationRows.push({ value: loc, copyInput, removeInput });
    }

    const dishBox = byId("split-dishes");
    dishBox.replaceChildren();
    splitDraft.dishRows = [];
    for (const dish of source.dishes || []) {
        const row = node("div", "", "checklist-item");
        const label = node("label", "");
        const checkbox = document.createElement("input");
        checkbox.type = "checkbox";
        checkbox.addEventListener("change", renderSplitPreview);
        label.appendChild(checkbox);
        const desc = dish.name + "（" + (ratingLabels[dish.rating] || dish.rating) + (dish.archived ? " · 已归档" : "") + "）";
        label.appendChild(node("span", desc));
        row.appendChild(label);
        dishBox.appendChild(row);
        splitDraft.dishRows.push({ id: dish.id, name: dish.name, checkbox });
    }
    if (!splitDraft.dishRows.length) {
        dishBox.appendChild(node("p", "源店铺暂无菜品。", "empty"));
    }

    const historyBox = byId("split-history");
    historyBox.replaceChildren();
    splitDraft.historyRows = [];
    const visits = state.history.filter(item => item.shopId === source.id);
    for (const visit of visits) {
        const row = node("div", "", "checklist-item");
        const label = node("label", "");
        const checkbox = document.createElement("input");
        checkbox.type = "checkbox";
        checkbox.addEventListener("change", renderSplitPreview);
        label.appendChild(checkbox);
        const text = formatHistoryDate(visit.selectedAt) + " · " + historyLabel(visit, source)
            + (visit.note ? " · 备注：" + visit.note : "");
        label.appendChild(node("span", text));
        row.appendChild(label);
        historyBox.appendChild(row);
        splitDraft.historyRows.push({ visit, checkbox });
    }
    if (!splitDraft.historyRows.length) {
        historyBox.appendChild(node("p", "源店铺暂无关联历史记录。", "empty"));
    }
}

function splitSelections() {
    const moveDishIds = splitDraft.dishRows.filter(r => r.checkbox.checked).map(r => r.id);
    const moveHistoryRows = splitDraft.historyRows.filter(r => r.checkbox.checked).map(r => r.visit);
    const locations = splitDraft.locationRows.filter(r => r.copyInput.checked).map(r => r.value);
    const removeLocationsFromSource = splitDraft.locationRows
        .filter(r => r.copyInput.checked && r.removeInput.checked)
        .map(r => r.value);
    return { moveDishIds, moveHistoryRows, locations, removeLocationsFromSource };
}

function renderSplitPreview() {
    const preview = byId("split-preview");
    preview.replaceChildren();
    const source = findChoice(splitDraft?.sourceId);
    if (!source) return;
    const { moveDishIds, moveHistoryRows, locations, removeLocationsFromSource } = splitSelections();
    const moveDishSet = new Set(moveDishIds);
    const moveHistorySet = new Set(moveHistoryRows.map(v => v.id));

    const movedDishesDetached = [];
    const stayedDishesDetached = [];
    for (const row of state.history) {
        if (row.shopId !== source.id || !Array.isArray(row.items)) continue;
        if (moveHistorySet.has(row.id)) {
            for (const item of row.items) {
                if (item.dishId !== null && !moveDishSet.has(item.dishId)) {
                    movedDishesDetached.push(item.name);
                }
            }
        } else {
            for (const item of row.items) {
                if (item.dishId !== null && moveDishSet.has(item.dishId)) {
                    stayedDishesDetached.push(item.name);
                }
            }
        }
    }

    const affectedSnapshotCount = moveHistoryRows.filter(row => row.spotNameSnapshot === source.name).length;
    const syncLabel = byId("split-sync-label");
    const syncBox = byId("split-sync-history");
    syncLabel.hidden = !affectedSnapshotCount;
    if (affectedSnapshotCount > 0 && !splitDraft.syncTouched) {
        syncBox.checked = true;
    } else if (!affectedSnapshotCount) {
        splitDraft.syncTouched = false;
        syncBox.checked = false;
    }
    const targetName = byId("split-name").value.trim() || "新店";
    byId("split-sync-text").textContent = "同时将 " + affectedSnapshotCount + " 条所选历史中的店名快照改为「" + targetName + "」";

    preview.appendChild(node("p",
        "将迁出菜品 " + moveDishIds.length + " 道、历史 " + moveHistoryRows.length + " 条"
        + (locations.length ? "、带出地点 " + locations.length + " 个" : "")
        + (removeLocationsFromSource.length ? "（从源店移除 " + removeLocationsFromSource.length + " 个）" : "") + "。"
    ));
    if (movedDishesDetached.length) {
        preview.appendChild(node("p",
            "提示：所选历史中有 " + movedDishesDetached.length + " 处菜品引用仍留在源店，拆分后将断开 dishId 并保留菜名（" + movedDishesDetached.join("、") + "）。",
            "preview-warning"
        ));
    }
    if (stayedDishesDetached.length) {
        preview.appendChild(node("p",
            "提示：留在源店的历史中有 " + stayedDishesDetached.length + " 处引用了迁出菜品，拆分后将断开 dishId 并保留菜名（" + stayedDishesDetached.join("、") + "）。",
            "preview-warning"
        ));
    }
    if (childShops(source.id).length) {
        preview.appendChild(node("p", "说明：源店已有的下属档口仍保留在源店名下，如需调整请在档口详情的「编辑属性」中修改。"));
    }
}

function openSplitDialog(source) {
    if (!source || splitSaving) return;
    splitDraft = { sourceId: source.id, syncTouched: false, locationRows: [], dishRows: [], historyRows: [] };
    refreshBrandSuggestions();
    byId("split-source").textContent = "从「" + source.name + "」拆出新店";
    byId("split-name").value = "";
    byId("split-kind").value = source.kind === "canteen" ? "stall" : "shop";
    populateParentSelect(byId("split-parent"), new Set(), source.kind === "canteen" ? source.id : null);
    byId("split-brand").value = "";
    byId("split-archived").checked = false;
    byId("split-extra-aliases").value = "";
    byId("split-extra-locations").value = "";
    byId("split-extra-tags").value = "";
    byId("split-sync-history").checked = false;
    byId("split-error").textContent = "";
    renderSplitChecklists(source);
    renderSplitPreview();
    byId("split-dialog").showModal();
    byId("split-name").focus();
}

function cancelSplit() {
    if (splitSaving) return;
    if (byId("split-dialog").open) byId("split-dialog").close();
    splitDraft = null;
}

async function confirmSplit() {
    if (!splitDraft || splitSaving) return;
    const source = findChoice(splitDraft.sourceId);
    if (!source) return;
    const error = byId("split-error");
    error.textContent = "";
    let spec;
    try {
        const { moveDishIds, moveHistoryRows, locations, removeLocationsFromSource } = splitSelections();
        const extraAliases = parseMetaInputList(byId("split-extra-aliases").value);
        const extraLocations = parseMetaInputList(byId("split-extra-locations").value);
        const extraTags = parseMetaInputList(byId("split-extra-tags").value);
        const mergedLocations = [];
        const locKeys = new Set();
        for (const loc of [...locations, ...extraLocations]) {
            const key = AppValidation.foldedKey(loc);
            if (!locKeys.has(key)) {
                locKeys.add(key);
                mergedLocations.push(loc);
            }
        }
        const rawBrand = byId("split-brand").value;
        spec = {
            name: AppValidation.normalizeFood(byId("split-name").value),
            kind: byId("split-kind").value,
            parentId: byId("split-parent").value ? Number(byId("split-parent").value) : null,
            brand: rawBrand.trim() ? AppValidation.normalizeBrand(rawBrand) : null,
            archived: Boolean(byId("split-archived").checked),
            aliases: extraAliases,
            locations: mergedLocations,
            tags: extraTags,
            dishIds: moveDishIds,
            historyIds: moveHistoryRows.map(v => v.id),
            removeLocationsFromSource,
            updateHistory: Boolean(byId("split-sync-history").checked && !byId("split-sync-label").hidden)
        };
    } catch (err) {
        error.textContent = err.message;
        return;
    }
    splitSaving = true;
    const controls = [
        "split-name", "split-kind", "split-parent", "split-brand", "split-archived",
        "split-extra-aliases", "split-extra-locations", "split-extra-tags",
        "split-sync-history", "confirm-split", "cancel-split"
    ].map(byId);
    const checklistInputs = [];
    for (const row of splitDraft.locationRows || []) {
        checklistInputs.push({ el: row.copyInput, prev: row.copyInput.disabled });
        checklistInputs.push({ el: row.removeInput, prev: row.removeInput.disabled });
    }
    for (const row of splitDraft.dishRows || []) {
        checklistInputs.push({ el: row.checkbox, prev: row.checkbox.disabled });
    }
    for (const row of splitDraft.historyRows || []) {
        checklistInputs.push({ el: row.checkbox, prev: row.checkbox.disabled });
    }
    controls.forEach(control => { control.disabled = true; });
    checklistInputs.forEach(item => { item.el.disabled = true; });
    try {
        const result = await runAction(
            () => AppApi.splitShop(source.id, spec),
            outcome => {
                const r = outcome.report;
                const parts = ["已拆出新店「" + outcome.created.name + "」"];
                parts.push("迁出菜品 " + r.movedDishCount + "、历史 " + r.movedHistoryCount);
                if (r.removedSourceLocations.length) parts.push("源店移除地点 " + r.removedSourceLocations.length);
                if (r.warnings.length) parts.push("已断开菜品引用 " + r.warnings.length + " 处");
                parts.push("已自动保存快照");
                return parts.join("；");
            },
            message => { error.textContent = message; }
        );
        if (result.ok) {
            const createdId = result.value.created.id;
            byId("split-dialog").close();
            splitDraft = null;
            history.replaceState({}, "", "#shops/" + createdId);
            renderRoute();
        }
    } finally {
        splitSaving = false;
        controls.forEach(control => { control.disabled = false; });
        checklistInputs.forEach(item => { item.el.disabled = item.prev; });
    }
}

function mealOption(label, title, comment, handler, style) {
    const button = action("", handler, "meal-option");
    button.appendChild(node("span", label, style));
    const info = node("span", "");
    info.appendChild(node("strong", title));
    if (comment) info.appendChild(node("small", comment));
    button.appendChild(info);
    return button;
}

let mealDraft = null;
let mealSaving = false;

function renderMealDraft() {
    const shop = findChoice(mealDraft?.shopId);
    if (!shop) return;
    const options = byId("meal-options");
    options.replaceChildren();
    const restaurant = mealOption("餐厅", shop.name, "", () => {
        mealDraft.items = [];
        renderMealDraft();
    });
    restaurant.setAttribute("aria-pressed", String(mealDraft.items.length === 0));
    options.appendChild(restaurant);
    shop.dishes.filter(dish => !dish.archived).forEach(dish => {
        const selected = mealDraft.items.some(item => item.dishId === dish.id);
        const button = mealOption(ratingLabels[dish.rating], dish.name, dish.comment, () => {
            if (mealSaving) return;
            const index = mealDraft.items.findIndex(item => item.dishId === dish.id);
            if (index < 0) mealDraft.items.push({dishId: dish.id, name: dish.name});
            else mealDraft.items.splice(index, 1);
            renderMealDraft();
        }, dish.rating);
        button.setAttribute("aria-pressed", String(selected));
        options.appendChild(button);
    });
    const temps = byId("meal-temporary-list");
    temps.replaceChildren();
    mealDraft.items.filter(item => item.dishId === null).forEach(item => {
        const button = action(item.name + "（移除）", () => {
            if (mealSaving) return;
            mealDraft.items = mealDraft.items.filter(candidate => candidate !== item);
            renderMealDraft();
        }, "meal-option");
        temps.appendChild(button);
    });
}

function addMealTemporary() {
    if (!mealDraft || mealSaving) return false;
    const input = byId("meal-temporary");
    try {
        const name = AppValidation.normalizeFood(input.value);
        mealDraft.items.push({dishId: null, name});
        input.value = "";
        byId("meal-error").textContent = "";
        renderMealDraft();
        return true;
    } catch (error) {
        byId("meal-error").textContent = error.message;
        input.focus();
        return false;
    }
}

async function recordMeal() {
    if (!mealDraft || mealSaving) return;
    if (byId("meal-temporary").value.trim() && !addMealTemporary()) return;
    const shopId = mealDraft.shopId;
    const visit = {shopId, items: mealDraft.items.map(item => ({...item})), note: byId("meal-note").value};
    const error = byId("meal-error");
    try {
        AppValidation.normalizeNote(visit.note);
    } catch (err) {
        error.textContent = err.message;
        return;
    }
    mealSaving = true;
    const controls = [
        ...byId("meal-options").children, ...byId("meal-temporary-list").children,
        ...["meal-temporary", "meal-note", "add-meal-temporary", "save-meal", "cancel-meal"].map(byId)
    ];
    controls.forEach(control => { control.disabled = true; });
    error.textContent = "";
    try {
        const result = await runAction(() => AppApi.recordVisit(visit), "已记录用餐", message => {
            error.textContent = message;
        });
        if (result.ok) {
            byId("meal-dialog").close();
            mealDraft = null;
            if (state.pendingShopId === shopId) cancelFoodChoice();
        }
    } finally {
        mealSaving = false;
        controls.forEach(control => { control.disabled = false; });
    }
}

async function openMealDialog(shopId) {
    const shop = findChoice(shopId);
    if (!shop || mealSaving) return;
    mealDraft = {shopId: shop.id, items: []};
    byId("meal-shop").textContent = shop.name;
    byId("meal-temporary").value = "";
    byId("meal-note").value = "";
    byId("meal-error").textContent = "";
    renderMealDraft();
    byId("meal-dialog").showModal();
}

function cancelMeal() {
    if (mealSaving) return;
    if (byId("meal-dialog").open) byId("meal-dialog").close();
    mealDraft = null;
}

function renderHome() {
    renderRandomFilters();
    const eligible = activeChoices().filter(shop => matchesShopFacets(shop, randomFacets));
    const groups = buildRandomGroups(eligible, randomFacets.dedupeBrand);
    if (state.pendingShopId != null && !eligible.some(shop => shop.id === state.pendingShopId)) {
        state.pendingShopId = null;
    }
    const shop = eligible.find(candidate => candidate.id === state.pendingShopId) || null;
    byId("view-dishes").hidden = !shop;
    randomChoiceBtn.textContent = shop ? "换一家" : "随机选一家";
    randomChoiceBtn.classList.toggle("primary", !shop);
    foodChosen.textContent = shop ? shop.name : "今天吃什么？";
    if (shop) state.pendingFoodChoice = shop.name;
    else {
        state.pendingFoodChoice = null;
        selectionActions.hidden = true;
    }
    const good = (shop?.dishes || []).filter(d => d.rating === "good" && !d.archived).slice(0, 3);
    const shopMeta = shop
        ? [...(shop.locations || []).map(t => metaValue(t, "location")), ...(shop.tags || []).map(t => metaValue(t, "tag"))].join(" · ")
        : "";
    if (shop) {
        const bKey = brandKey(shop);
        const peerGroup = randomFacets.dedupeBrand && bKey
            ? groups.find(group => group.key === "brand:" + bKey)
            : null;
        const brandNote = peerGroup && peerGroup.shops.length > 1
            ? "同品牌 " + peerGroup.shops.length + " 家（已按品牌去重）"
            : "";
        byId("recommendations").textContent = [
            shopMeta,
            good.length ? "推荐 " + good.map(d => d.name).join("、") : "",
            brandNote
        ].filter(Boolean).join(" — ");
    } else if (!eligible.length && hasActiveRandomFacets()) {
        byId("recommendations").textContent = "当前筛选条件下没有可选店铺";
    } else if (randomFacets.dedupeBrand && groups.length < eligible.length) {
        byId("recommendations").textContent = "从 " + eligible.length + " 家店中挑一家（按品牌去重 " + groups.length + " 组）";
    } else if (hasActiveRandomFacets()) {
        byId("recommendations").textContent = "从符合条件的 " + eligible.length + " 家店里挑一家";
    } else {
        byId("recommendations").textContent = "从 " + eligible.length + " 家店里挑一家";
    }
    byId("recent").replaceChildren();
    for (const row of state.history.slice(0, 5)) {
        const current = findChoice(row.shopId);
        const label = historyLabel(row, current);
        const li = node("li", "");
        const item = current ? action(label, () => openShop(current.id), "row") : node("div", label, "row");
        item.appendChild(node("small", formatHistoryDate(row.selectedAt)));
        li.appendChild(item);
        byId("recent").appendChild(li);
    }
    if (!state.history.length) byId("recent").appendChild(node("li", "还没有用餐记录", "empty"));
}

async function renderSnapshots() {
    const list = byId("snapshots");
    try {
        const snapshots = await AppApi.listSnapshots();
        list.replaceChildren();
        for (const saved of snapshots) {
            const li = node("li", "", "row");
            li.appendChild(node("span", new Date(saved.createdAt).toLocaleString("zh-CN") + " · " + saved.choiceCount + " 家店 · " + saved.historyCount + " 条记录"));
            li.appendChild(action("恢复", async () => {
                if (!window.confirm("将以此快照替换所有店铺、菜品及历史。恢复前会保存当前数据。")) return;
                const result = await runAction(() => AppApi.restoreSnapshot(saved.id), "快照已恢复");
                if (result.ok) resetAfterRestore(result.value);
            }));
            list.appendChild(li);
        }
        if (!snapshots.length) list.appendChild(node("li", "暂无快照", "empty"));
    } catch (error) { setStatus(error.message, "error"); }
}

function resetAfterRestore(data) {
    state.pendingShopId = activeShop = null;
    state.expandedChoices = {};
    state.metaDrafts = {};
    Object.keys(expandedBrands).forEach(key => delete expandedBrands[key]);
    setState(data);
    hideImportPreview();
    importFileInput.value = "";
    renderAll();
}

function renderOverview() {
    const archivedShops = state.choices.filter(shop => shop.archived).length;
    const dishCount = state.choices.reduce((n, shop) => n + (shop.dishes || []).length, 0);
    const archivedDishes = state.choices.reduce((n, shop) => n + (shop.dishes || []).filter(d => d.archived).length, 0);
    byId("overview").textContent =
        state.choices.length + " 家店铺" + (archivedShops ? "（含归档 " + archivedShops + " 家）" : "")
        + " · " + dishCount + " 道菜" + (archivedDishes ? "（含归档 " + archivedDishes + " 道）" : "")
        + " · " + state.history.length + " 次用餐";
    if (!byId("settings-view").hidden && AppApi.listSnapshots) renderSnapshots();
}

function tabs(id, change) {
    for (const button of byId(id).children) {
        button.addEventListener("click", () => {
            selectTab(id, button.dataset.value);
            change(button.dataset.value);
        });
    }
}

function bindViews() {
    if (window.history) history.scrollRestoration = "manual";
    window.addEventListener("popstate", () => {
        if (byId("split-dialog").open) {
            cancelSplit();
        } else if (byId("merge-dialog").open) {
            cancelMerge();
        } else if (byId("shop-meta-dialog").open) {
            cancelShopMeta();
        } else if (byId("meal-dialog").open) {
            cancelMeal();
        } else if (byId("dish-dialog").open) {
            cancelDish();
            if (byId("dish-dialog").open) {
                const target = activeShop && findChoice(activeShop) ? "#shops/" + activeShop : "#shops";
                if (window.location.hash !== target) {
                    history.pushState({from: Boolean(history.state?.from)}, "", target);
                }
                return;
            }
        }
        renderRoute();
    });
    byId("shop-back").addEventListener("click", () => history.state?.from ? history.back() : navigate("shops"));
    byId("new-shop").addEventListener("click", () => {
        byId("add-shop").hidden = !byId("add-shop").hidden;
        foodChoiceInput.focus();
    });
    byId("record-shop").addEventListener("click", async event => {
        const button = event.currentTarget;
        button.disabled = true;
        await openMealDialog(activeShop);
        button.disabled = false;
    });
    byId("new-dish").addEventListener("click", () => editDish(null));
    byId("view-dishes").addEventListener("click", () => openShop(state.pendingShopId));
    byId("dish-form").addEventListener("submit", e => { e.preventDefault(); writeDish(false); });
    byId("dish-dialog").addEventListener("cancel", e => { e.preventDefault(); cancelDish(); });
    byId("cancel-dish").addEventListener("click", cancelDish);
    byId("archive-dish").addEventListener("click", archiveDish);
    byId("shop-meta-form").addEventListener("submit", e => { e.preventDefault(); saveShopMeta(); });
    byId("shop-meta-dialog").addEventListener("cancel", e => { e.preventDefault(); cancelShopMeta(); });
    byId("cancel-shop-meta").addEventListener("click", cancelShopMeta);
    byId("merge-target").addEventListener("change", renderMergePreview);
    byId("merge-sync-history").addEventListener("change", renderMergePreview);
    byId("merge-dialog").addEventListener("cancel", e => { e.preventDefault(); cancelMerge(); });
    byId("cancel-merge").addEventListener("click", cancelMerge);
    byId("confirm-merge").addEventListener("click", confirmMerge);
    byId("split-name").addEventListener("input", renderSplitPreview);
    byId("split-sync-history").addEventListener("change", () => {
        if (splitDraft) splitDraft.syncTouched = true;
        renderSplitPreview();
    });
    byId("split-dialog").addEventListener("cancel", e => { e.preventDefault(); cancelSplit(); });
    byId("cancel-split").addEventListener("click", cancelSplit);
    byId("confirm-split").addEventListener("click", confirmSplit);
    byId("cancel-meal").addEventListener("click", cancelMeal);
    byId("save-meal").addEventListener("click", recordMeal);
    byId("add-meal-temporary").addEventListener("click", addMealTemporary);
    byId("meal-temporary").addEventListener("keydown", event => {
        if (event.key === "Enter") { event.preventDefault(); addMealTemporary(); }
    });
    byId("meal-dialog").addEventListener("cancel", e => { e.preventDefault(); cancelMeal(); });
    byId("delete-dish").addEventListener("click", () => writeDish(true));
    byId("comment").addEventListener("input", countComment);
    byId("dish-name").addEventListener("input", checkDishName);
    tabs("shop-filters", value => { shopFilter = value; renderFoodChoices(); });
    byId("filter-kind").addEventListener("change", () => {
        shopFacets.kind = byId("filter-kind").value;
        renderFoodChoices();
    });
    byId("filter-location").addEventListener("change", () => {
        shopFacets.location = byId("filter-location").value;
        renderFoodChoices();
    });
    byId("filter-brand").addEventListener("change", () => {
        shopFacets.brand = byId("filter-brand").value;
        renderFoodChoices();
    });
    byId("filter-tag").addEventListener("change", () => {
        shopFacets.tag = byId("filter-tag").value;
        renderFoodChoices();
    });
    byId("group-by-brand").addEventListener("change", () => {
        shopFacets.groupByBrand = Boolean(byId("group-by-brand").checked);
        renderFoodChoices();
    });
    byId("clear-shop-facets").addEventListener("click", () => {
        resetShopFacets();
        renderFoodChoices();
    });
    byId("random-location").addEventListener("change", () => {
        randomFacets.location = byId("random-location").value;
        setFormError("");
        renderHome();
    });
    byId("random-kind").addEventListener("change", () => {
        randomFacets.kind = byId("random-kind").value;
        setFormError("");
        renderHome();
    });
    byId("random-tag").addEventListener("change", () => {
        randomFacets.tag = byId("random-tag").value;
        setFormError("");
        renderHome();
    });
    byId("random-dedupe-brand").addEventListener("change", () => {
        randomFacets.dedupeBrand = Boolean(byId("random-dedupe-brand").checked);
        renderHome();
    });
    tabs("dish-filters", value => { dishFilter = value; renderDishes(findChoice(activeShop)); });
    tabs("record-tabs", value => {
        byId("records").hidden = value !== "list";
        byId("stats").hidden = value !== "stats";
    });
    byId("update-app").addEventListener("click", async () => {
        try {
            const registration = await navigator.serviceWorker?.getRegistration();
            if (!registration) return setStatus("当前环境未启用离线应用", "info");
            await registration.update();
            setStatus(registration.waiting || registration.installing ? "发现更新，请按顶部提示刷新" : "已是最新版本", "info");
        } catch (error) { setStatus("检查更新失败，请检查网络连接", "error"); }
    });
}
