"use strict";

// 页面只保存筛选条件与当前店铺 ID。每次写入后从统一状态重新读取。
const byId = id => document.getElementById(id);
let activeShop = null;
let shopFilter = "all";
let dishFilter = "all";
let editingDish;
let originalDish;
const routes = {home: "home-view", shops: "choices-view", records: "history-view", settings: "settings-view"};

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
        .map(d => d.name).join("、");
}

function renderShopRow(shop) {
    const row = node("li", "");
    row.dataset.id = shop.id;
    const button = action("", () => openShop(shop.id), "shop");
    if (shop.id === activeShop) button.setAttribute("aria-current", "true");
    const dishes = shop.dishes || [];
    const good = dishes.filter(d => d.rating === "good").length;
    const info = node("span", "");
    info.appendChild(node("strong", shop.name));
    const match = matchedDishes(shop, state.choiceFilter);
    const tags = (shop.tags || []).map(t => metaValue(t, "tag")).join(" · ");
    if (match || tags) info.appendChild(node("small", match ? "菜品 · " + match : tags));
    button.appendChild(info);
    button.appendChild(node("small", dishes.length ? "好吃 " + good + "  /  不好吃 " + (dishes.length-good) + "  ›" : "未记录  ›"));
    row.appendChild(button);
    return row;
}

function selectTab(id, value) {
    for (const button of byId(id).children) {
        button.setAttribute("aria-pressed", String(button.dataset.value === value));
    }
}

function renderDetail() {
    const shop = findChoice(activeShop);
    byId("detail").hidden = !shop;
    byId("choices-view").classList.toggle("has-shop", Boolean(shop));
    byId("shop-editor").replaceChildren();
    if (!shop) return;
    byId("shop-editor").appendChild(renderShopEditor(shop));
    const visits = state.history.filter(row => row.shopId === shop.id);
    byId("shop-visits").textContent = visits.length
        ? "吃过 " + visits.length + " 次 · 上次 " + formatHistoryDate(visits[0].selectedAt)
        : "还没有用餐记录";
    renderDishes(shop);
}

function renderDishes(shop) {
    const list = byId("dishes");
    list.replaceChildren();
    const labels = {all:"全部", good:"好吃", bad:"不好吃"};
    const filtered = value => shop.dishes.filter(d => value === "all" || d.rating === value);
    selectTab("dish-filters", dishFilter);
    for (const button of byId("dish-filters").children) {
        const value = button.dataset.value;
        button.textContent = labels[value] + " " + filtered(value).length;
    }
    for (const dish of filtered(dishFilter)) {
        const row = node("li", "");
        const button = action("", () => editDish(dish), "dish");
        button.appendChild(node("span", labels[dish.rating], dish.rating));
        const info = node("span", dish.name);
        if (dish.comment) info.appendChild(node("small", dish.comment));
        button.appendChild(info);
        button.appendChild(node("span", "›"));
        row.appendChild(button);
        list.appendChild(row);
    }
    if (!list.children.length) list.appendChild(node("li", shop.dishes.length ? "暂无此类菜品" : "记下第一道菜，下次点单时就能看到。", "empty"));
}

function dishData() {
    return {name: byId("dish-name").value, rating: byId("dish-form").elements.rating.value, comment: byId("comment").value};
}

function countComment() {
    const count = Array.from(byId("comment").value).length;
    byId("counter").textContent = count + " / 200";
    byId("comment").setCustomValidity(count > 200 ? "请将评价缩短至 200 字以内" : "");
}

function editDish(dish) {
    editingDish = dish;
    byId("dish-title").textContent = dish ? "编辑菜品" : "添加菜品";
    byId("delete-dish").hidden = !dish;
    byId("dish-name").value = dish?.name || "";
    byId("dish-form").elements.rating.value = dish?.rating || "";
    byId("comment").value = dish?.comment || "";
    byId("dish-error").textContent = "";
    originalDish = JSON.stringify(dishData());
    countComment();
    byId("dish-dialog").showModal();
}

function cancelDish() {
    if (JSON.stringify(dishData()) === originalDish || window.confirm("放弃未保存的修改？")) {
        byId("dish-dialog").close();
    }
}

async function writeDish(remove) {
    if (remove && !window.confirm("删除「" + editingDish.name + "」和评价？")) return;
    const data = dishData();
    const shopId = activeShop;
    byId("save-dish").disabled = byId("delete-dish").disabled = true;
    const result = await runAction(() => remove
        ? AppApi.deleteDish(shopId, editingDish.id)
        : AppApi.saveDish(shopId, editingDish?.id, data),
        remove ? "菜品已删除" : "菜品已保存", message => { byId("dish-error").textContent = message; });
    byId("save-dish").disabled = byId("delete-dish").disabled = false;
    if (result.ok) {
        byId("dish-dialog").close();
        dishFilter = "all";
        if (findChoice(activeShop)) renderDishes(findChoice(activeShop));
        byId("new-dish").focus({preventScroll:true});
    }
}

function renderHome() {
    const shop = findChoice(state.pendingShopId);
    byId("view-dishes").hidden = !shop;
    randomChoiceBtn.textContent = shop ? "换一家" : "随机选一家";
    randomChoiceBtn.classList.toggle("primary", !shop);
    foodChosen.textContent = shop ? shop.name : "今天吃什么？";
    if (shop) state.pendingFoodChoice = shop.name;
    else {
        state.pendingFoodChoice = null;
        selectionActions.hidden = true;
    }
    const good = (shop?.dishes || []).filter(d => d.rating === "good").slice(0, 3);
    byId("recommendations").textContent = shop
        ? [shop.tags.map(t => metaValue(t, "tag")).join(" · "), good.length ? "推荐 " + good.map(d => d.name).join("、") : ""].filter(Boolean).join(" — ")
        : "从 " + state.choices.length + " 家店里挑一家";
    byId("recent").replaceChildren();
    for (const row of state.history.slice(0, 5)) {
        const current = findChoice(row.shopId);
        const li = node("li", "");
        const item = current ? action(current.name, () => openShop(current.id), "row") : node("div", row.food, "row");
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
    setState(data);
    hideImportPreview();
    importFileInput.value = "";
    renderAll();
}

function renderOverview() {
    const count = state.choices.reduce((n, shop) => n + (shop.dishes || []).length, 0);
    byId("overview").textContent = state.choices.length + " 家店铺 · " + count + " 道菜 · " + state.history.length + " 次用餐";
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
        if (byId("dish-dialog").open) {
            cancelDish();
            if (byId("dish-dialog").open) {
                history.pushState({from:true}, "", "#shops/" + activeShop);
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
        const shop = findChoice(activeShop);
        const result = await runAction(() => AppApi.addHistory(shop.name), "已记录用餐");
        if (result.ok && state.pendingShopId === shop.id) cancelFoodChoice();
        button.disabled = false;
    });
    byId("new-dish").addEventListener("click", () => editDish(null));
    byId("view-dishes").addEventListener("click", () => openShop(state.pendingShopId));
    byId("dish-form").addEventListener("submit", e => { e.preventDefault(); writeDish(false); });
    byId("dish-dialog").addEventListener("cancel", e => { e.preventDefault(); cancelDish(); });
    byId("cancel-dish").addEventListener("click", cancelDish);
    byId("delete-dish").addEventListener("click", () => writeDish(true));
    byId("comment").addEventListener("input", countComment);
    tabs("shop-filters", value => { shopFilter = value; renderFoodChoices(); });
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
