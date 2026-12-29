"use strict";

/*
 * 渲染路径的冒烟测试：node tests/test_render.js
 *
 * 用极简 DOM 桩把 index.js 真正执行一遍，断言：
 * - 启动渲染不抛异常（抓「函数名写错 / 字段名拼错 / 取到 null」这类只有打开页面才会炸的问题）
 * - 店铺默认折叠：卡片上只有名字、只读的别名/地点/标签预览和一个「编辑」按钮，没有输入框
 * - 「编辑」原地展开/收起三个输入框，可同时展开多张，加别名后不会自己收起来
 * - 列表内筛选按名字/别名/地点/标签生效，筛选词和展开状态都扛得住整表重渲染
 * - 没提交的输入内容（草稿）不会因为筛选或在别处提交而被抹掉；提交成功清掉、失败留着
 * - 展开态和草稿按 `id|名字` 索引，整表被换掉时不会带到新店铺上
 * - focusMeta 是"一次性焦点请求"，刷新失败后不会在下一次重渲染时抢走光标
 * - 折叠态不写悬空的 aria-controls；收起时把焦点交回「编辑」按钮；live region 不空写
 * - 新加的店铺自动展开编辑器；筛选词不匹配时把筛选清掉，免得加完就"消失"
 * - 搜索框输入 KFC / 快餐 / 多关键词时结果和提示正确
 * - 历史记录编辑器能同时改食物和时间，且时间按本机时区换算
 * - 首页和可选项页的静态结构（欢迎语位置、筛选框在列表上方）
 *
 * 这不是浏览器回归测试：布局、CSS、真实焦点和滚动行为都不在覆盖范围内。
 * DOM 桩按契约实现了 index.js 用到的那几种能力（含 focus 与 document.activeElement
 * 的互斥语义、replaceChildren 摘掉旧子节点），改桩时要保持和浏览器一致。
 */

// 时区固定为 +08:00：UTC 存储 ↔ 本地控件的换算断言在 TZ=UTC 下会退化成恒真。
process.env.TZ = "Asia/Shanghai";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const AppSearch = require("../search.js");

if (new Date("2026-06-15T09:30:00Z").getTimezoneOffset() !== -480) {
    console.error("FAIL - 无法把测试时区固定为 Asia/Shanghai，本地时间换算的断言会失去意义");
    process.exit(1);
}

class FakeClassList {
    constructor() {
        this.values = new Set();
    }
    add(...names) {
        names.forEach((name) => this.values.add(name));
    }
    remove(...names) {
        names.forEach((name) => this.values.delete(name));
    }
    toggle(name, force) {
        if (force) {
            this.values.add(name);
        } else {
            this.values.delete(name);
        }
    }
    contains(name) {
        return this.values.has(name);
    }
}

class FakeElement {
    constructor(tagName) {
        this.tagName = String(tagName).toUpperCase();
        this.children = [];
        this.parentElement = null;
        this.classList = new FakeClassList();
        this.dataset = {};
        this.attributes = {};
        this.listeners = {};
        this.style = {};
        this.textContent = "";
        this.value = "";
        this.hidden = false;
        this.disabled = false;
        this.focused = false;
        this.files = null;
        this.scrolledIntoView = false;
        this.open = false;
    }

    showModal() {
        this.open = true;
    }

    close() {
        this.open = false;
    }

    setCustomValidity(message) {
        this.customValidity = String(message || "");
    }

    appendChild(child) {
        child.parentElement = this;
        this.children.push(child);
        return child;
    }

    replaceChildren(...nodes) {
        // 真实 DOM 会把被移除的子节点从文档里摘掉（parentElement 变 null）。
        // 桩也要这么做，否则"元素还在文档里"的判断会失真。
        this.children.forEach((child) => {
            child.parentElement = null;
        });
        this.children = [];
        nodes.forEach((node) => this.appendChild(node));
    }

    setAttribute(name, value) {
        this.attributes[name] = String(value);
    }

    getAttribute(name) {
        return this.attributes[name];
    }

    removeAttribute(name) {
        delete this.attributes[name];
    }

    contains(node) {
        if (!node) {
            return false;
        }
        return this.descendants().includes(node);
    }

    addEventListener(type, handler) {
        (this.listeners[type] = this.listeners[type] || []).push(handler);
    }

    dispatch(type, event) {
        (this.listeners[type] || []).forEach((handler) => handler(event || {}));
    }

    focus() {
        this.focused = true;
        // 焦点是"当前文档里只有一个元素持有"的东西：桩里也照这个语义维护，
        // 否则 index.js 里 document.activeElement 的判断测不出来。
        if (this.ownerDocument) {
            if (this.ownerDocument.activeElement
                && this.ownerDocument.activeElement !== this) {
                this.ownerDocument.activeElement.focused = false;
            }
            this.ownerDocument.activeElement = this;
        }
    }

    scrollIntoView() {
        this.scrolledIntoView = true;
    }

    click() {
        this.dispatch("click");
    }

    remove() {
        if (!this.parentElement) {
            return;
        }
        const index = this.parentElement.children.indexOf(this);
        if (index >= 0) {
            this.parentElement.children.splice(index, 1);
        }
        this.parentElement = null;
    }

    closest(selector) {
        let node = this.parentElement;
        while (node) {
            if (node.matches(selector)) {
                return node;
            }
            node = node.parentElement;
        }
        return null;
    }

    matches(selector) {
        if (selector.charAt(0) === ".") {
            return this.classList.contains(selector.slice(1));
        }
        return selector === this.tagName.toLowerCase();
    }

    querySelector(selector) {
        // 只实现 index.js 用到的那几种选择器。
        const match = selector.match(
            /^input\[data-choice-id="([^"]+)"\]\[data-meta-kind="([^"]+)"\]$/
        );
        if (match) {
            return this.descendants().find(
                (node) =>
                    node.tagName === "INPUT" &&
                    String(node.dataset.choiceId) === match[1] &&
                    node.dataset.metaKind === match[2]
            ) || null;
        }
        // 单个类名选择器（原地展开/收起时找 .choice-meta 和 .edit-choice）。
        const byClass = selector.match(/^\.([A-Za-z0-9_-]+)$/);
        if (byClass) {
            return this.descendants().find(
                (node) => node.classList.contains(byClass[1])
            ) || null;
        }
        return null;
    }

    descendants() {
        const found = [];
        this.children.forEach((child) => {
            found.push(child);
            found.push(...child.descendants());
        });
        return found;
    }

    text() {
        const own = typeof this.textContent === "string" ? this.textContent : "";
        return own + this.children.map((child) => child.text()).join("");
    }
}

const IDS = [
    "user-food-choice", "display-food-choice", "form-error", "choice-form-error",
    "app-status", "retry-load-btn", "food-choice", "selection-actions",
    "food-search-input", "food-search-results", "random-choice-btn",
    "add-food-choice-btn", "confirm-choice-btn", "cancel-choice-btn",
    "choice-filter-input", "choice-filter-note",
    "food-history", "clear-history-btn", "total-count", "unique-count",
    "food-ranking", "trend-summary", "export-data-btn", "import-file-input",
    "import-data-btn", "import-preview", "import-summary", "merge-import-btn",
    "replace-import-btn",
    "history-filters", "history-note", "history-more", "history-more-btn",
    "meal-dialog", "meal-title", "meal-shop", "meal-options", "cancel-meal",
    "save-meal", "meal-temporary", "meal-note", "meal-error", "meal-temporary-list", "add-meal-temporary"
];

const CHOICES = [
    {
        id: 9, name: "肯德基", aliases: [{ id: 1, alias: "KFC" }],
        locations: [{ id: 1, location: "梅园" }], tags: [{ id: 1, tag: "快餐" }],
        dishes: [
            { id: 1, name: "香辣鸡腿堡", rating: "good", comment: "脆" },
            { id: 2, name: "原味鸡", rating: "bad", comment: "柴" }
        ]
    },
    { id: 10, name: "麦当劳", aliases: [{ id: 2, alias: "McDonalds" }], locations: [], tags: [{ id: 2, tag: "快餐" }], dishes: [] },
    { id: 11, name: "米饭", aliases: [], locations: [], tags: [], dishes: [] },
    { id: 12, name: "重庆小面", aliases: [], locations: [], tags: [{ id: 3, tag: "面" }], dishes: [] }
];

const RECENT_WITH_MILLIS = new Date();
RECENT_WITH_MILLIS.setMilliseconds(123);

const STATE = {
    choices: CHOICES,
    history: [
        {
            id: "h1", shopId: 9, food: "肯德基", selectedAt: RECENT_WITH_MILLIS.toISOString(),
            editable: true, deletable: true
        },
        {
            id: "h2", shopId: 11, food: "米饭", selectedAt: new Date(Date.now() - 6 * 86400000).toISOString(),
            editable: false, deletable: false
        }
    ]
};

function createHarness(options) {
    const config = options || {};
    const elements = new Map();
    const historyUpdates = [];
    const historyAdds = [];
    const baseState = config.state || STATE;
    let current = JSON.parse(JSON.stringify(baseState));
    let nextMetaId = 100;
    let nextChoiceId = 500;
    let nextHistoryId = 1;
    const snapshot = () => JSON.parse(JSON.stringify(current));
    const findChoice = (choiceId) => current.choices.find((choice) => choice.id === choiceId);

    // index.html 里的三个排行榜范围按钮：桩不解析 HTML，这里按同样的契约造出来。
    const rankingFilters = [10, 20, 0].map((limit) => {
        const button = new FakeElement("button");
        button.classList.add("ranking-filter");
        button.dataset.limit = limit;
        return button;
    });

    const historyFilters = [7, 30, 0].map((days) => {
        const button = new FakeElement("button");
        button.classList.add("history-filter");
        button.dataset.days = String(days);
        return button;
    });

    const document = {
        getElementById(id) {
            if (!elements.has(id)) {
                const element = new FakeElement("div");
                element.ownerDocument = document;
                elements.set(id, element);
            }
            return elements.get(id);
        },
        createElement(tagName) {
            const element = new FakeElement(tagName);
            // 每个元素都认得 document，focus() 才能统一维护 activeElement。
            element.ownerDocument = document;
            return element;
        },
        createTextNode(text) {
            const node = new FakeElement("text");
            node.textContent = text;
            return node;
        },
        querySelectorAll(selector) {
            if (selector === ".ranking-filter") {
                return rankingFilters;
            }
            if (selector === ".history-filter") {
                return historyFilters;
            }
            return [];
        },
        // 真实 DOM 里 focus() 会更新它，index.js 靠它判断"焦点是否还在要收起的编辑器里"。
        activeElement: null,
        body: new FakeElement("body")
    };

    // 焦点断言依赖 ownerDocument 维护 activeElement。
    rankingFilters.forEach((button) => { button.ownerDocument = document; });
    historyFilters.forEach((button) => { button.ownerDocument = document; });

    const unusedApi = (name) => () => {
        throw new Error("渲染阶段不该调用 AppApi." + name);
    };
    const AppStore = require("../pwa/store.js");
    const sandbox = {
        document,
        history: {
            state: null,
            replaceState(nextState, _title, url) {
                this.state = nextState;
                if (url) sandbox.window.location.hash = url;
            },
            pushState(nextState, _title, url) {
                this.state = nextState;
                if (url) sandbox.window.location.hash = url;
            },
            back() {}
        },
        window: { confirm: () => true, addEventListener() {}, location: {hash:""} },
        AppSearch,
        AppStore,
        AppApi: {
            initialize: async () => snapshot(),
            getState: async () => {
                if (config.failRefresh) {
                    throw new Error("刷新失败");
                }
                return snapshot();
            },
            addChoice: async (name) => {
                const record = { id: nextChoiceId, name: name, aliases: [], locations: [], tags: [], dishes: [] };
                nextChoiceId += 1;
                current.choices.push(record);
                return { choice: record };
            },
            deleteChoice: unusedApi("deleteChoice"),
            addChoiceAlias: async (choiceId, alias) => {
                if (config.failAliasMutation) {
                    throw new Error("添加失败");
                }
                const record = { id: nextMetaId, alias: alias };
                nextMetaId += 1;
                findChoice(choiceId).aliases.push(record);
                return { alias: record };
            },
            deleteChoiceAlias: async (choiceId, aliasId) => {
                if (config.failAliasMutation) {
                    throw new Error("删除失败");
                }
                const choice = findChoice(choiceId);
                choice.aliases = choice.aliases.filter((item) => item.id !== aliasId);
                return { deleted: true };
            },
            addChoiceLocation: async (choiceId, location) => {
                if (config.failLocationMutation) {
                    throw new Error("添加失败");
                }
                const record = { id: nextMetaId, location: location };
                nextMetaId += 1;
                findChoice(choiceId).locations.push(record);
                return { location: record };
            },
            deleteChoiceLocation: async (choiceId, locationId) => {
                if (config.failLocationMutation) {
                    throw new Error("删除失败");
                }
                const choice = findChoice(choiceId);
                choice.locations = choice.locations.filter((item) => item.id !== locationId);
                return { deleted: true };
            },
            addChoiceTag: async (choiceId, tag) => {
                if (config.failAliasMutation) {
                    throw new Error("添加失败");
                }
                const record = { id: nextMetaId, tag: tag };
                nextMetaId += 1;
                findChoice(choiceId).tags.push(record);
                return { tag: record };
            },
            deleteChoiceTag: async (choiceId, tagId) => {
                if (config.failAliasMutation) {
                    throw new Error("删除失败");
                }
                const choice = findChoice(choiceId);
                choice.tags = choice.tags.filter((item) => item.id !== tagId);
                return { deleted: true };
            },
            recordVisit: async function(visit) {
                const shop = findChoice(visit.shopId);
                const result = await this.addHistory(visit.items[0]?.name || shop.name, shop.id);
                Object.assign(result.record, {items: JSON.parse(JSON.stringify(visit.items)), note: visit.note, spotNameSnapshot: shop.name});
                return result;
            },
            addHistory: async (food, shopId) => {
                const inferredShopId = shopId === undefined
                    ? (current.choices.find((shop) => shop.name === food) || {}).id
                    : shopId;
                const record = {
                    id: "new-h" + nextHistoryId,
                    shopId: inferredShopId,
                    food: food,
                    selectedAt: new Date().toISOString(),
                    editable: true,
                    deletable: true
                };
                nextHistoryId += 1;
                historyAdds.push({ food: food, shopId: shopId });
                current.history.unshift(record);
                return { record: record };
            },
            updateHistory: async (id, food, selectedAt, shopId) => {
                if (config.failHistoryUpdate) {
                    throw new Error("更新失败");
                }
                historyUpdates.push({ id: id, food: food, selectedAt: selectedAt, shopId: shopId });
                const record = current.history.find((item) => item.id === id);
                const previousFood = record.food;
                if (shopId !== undefined) {
                    record.shopId = shopId;
                } else if (previousFood !== food) {
                    // 对齐 store.updateHistory：省略 shopId 且改了食物名时按店名重新推断，
                    // 菜名通常匹配不到任何店铺，记录就会从店铺上掉下来。
                    const inferred = current.choices.find((shop) => shop.name === food);
                    record.shopId = inferred ? inferred.id : undefined;
                }
                record.food = food;
                record.selectedAt = selectedAt;
                return { record: record };
            },
            deleteHistory: unusedApi("deleteHistory"),
            clearHistory: unusedApi("clearHistory"),
            previewImport: unusedApi("previewImport"),
            applyImport: unusedApi("applyImport"),
            fetchExport: unusedApi("fetchExport"),
            saveDish: async (shopId, dishId, data) => {
                const shop = findChoice(shopId);
                if (!shop.dishes) shop.dishes = [];
                if (dishId == null) {
                    shop.dishes.push({ id: nextMetaId++, name: data.name, rating: data.rating, comment: data.comment || "", archived: false });
                } else {
                    const existing = shop.dishes.find(d => d.id === dishId);
                    Object.assign(existing, { name: data.name, rating: data.rating, comment: data.comment || "" });
                }
                return { updatedHistoryCount: 0 };
            },
            deleteDish: unusedApi("deleteDish"),
            setChoiceArchived: async (id, archived) => {
                const shop = findChoice(id);
                shop.archived = archived;
                return { choice: shop };
            },
            setDishArchived: async (shopId, dishId, archived) => {
                const shop = findChoice(shopId);
                const dish = shop.dishes.find(d => d.id === dishId);
                dish.archived = archived;
                return { shopId, dish };
            },
            updateShopMeta: async (id, patch) => {
                const shop = findChoice(id);
                Object.assign(shop, patch);
                return { choice: shop };
            },
            mergeShops: async () => { throw new Error("stub"); },
            splitShop: async () => { throw new Error("stub"); }
        },
        AppValidation: require("../pwa/validation.js"),
        URL: { createObjectURL: () => "blob:stub", revokeObjectURL: () => {} },
        console
    };

    const source = fs.readFileSync(path.join(__dirname, "..", "index.js"), "utf8");
    const shopFiltersEl = document.getElementById("shop-filters");
    ["all", "rated", "empty", "archived"].forEach((value) => {
        const button = document.createElement("button");
        button.dataset.value = value;
        shopFiltersEl.appendChild(button);
    });
    const dishFiltersEl = document.getElementById("dish-filters");
    ["all", "good", "neutral", "bad", "unrated", "archived"].forEach((value) => {
        const button = document.createElement("button");
        button.dataset.value = value;
        dishFiltersEl.appendChild(button);
    });
    document.getElementById("dish-form").elements = { rating: { value: "" } };
    document.getElementById("random-dedupe-brand").checked = true;
    vm.createContext(sandbox);
    vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "views.js"), "utf8"), sandbox);
    vm.runInContext(source, sandbox, { filename: "index.js" });
    // 独立测试编辑器组件：同时挂载多个实例以检查草稿和焦点隔离。
    sandbox.renderShopRow = sandbox.renderShopEditor;
    sandbox.openShop = () => {};

    return {
        elements,
        sandbox,
        options: config,
        historyUpdates: historyUpdates,
        historyAdds: historyAdds,
        rankingFilters: rankingFilters,
        historyFilters: historyFilters,
        element: (id) => document.getElementById(id),
        settle: async (times) => {
            const rounds = times || 2;
            for (let index = 0; index < rounds; index += 1) {
                await new Promise((resolve) => setTimeout(resolve, 0));
            }
        }
    };
}

function metaInputs(row) {
    return row.descendants().filter((node) => node.tagName === "INPUT" && node.dataset.metaKind);
}

function metaInput(row, kind) {
    return metaInputs(row).find((input) => input.dataset.metaKind === kind);
}

function metaAddButton(input) {
    return input.parentElement.children.find((node) => node.classList.contains("meta-add"));
}

function metaChip(row, text) {
    // 折叠预览里也有同名标签块，但只有编辑器里的那块带 × 按钮。
    return row.descendants().find(
        (node) => node.classList.contains("meta-chip")
            && !node.classList.contains("meta-chip-preview")
            && node.text().includes(text)
    );
}

function metaChipRemoveButton(chip) {
    return chip.children.find((node) => node.tagName === "BUTTON");
}

function previewChips(row) {
    return row.descendants().filter((node) => node.classList.contains("meta-chip-preview"));
}

function previewRow(row, kind) {
    return row.descendants().find(
        (node) => node.classList.contains("meta-preview-" + kind)
    );
}

function metaRow(row, kind) {
    const input = metaInput(row, kind);
    return input ? input.parentElement : null;
}

function editChoiceButton(row) {
    return row.descendants().find(
        (node) => node.tagName === "BUTTON" && node.classList.contains("edit-choice")
    );
}

// 展开第 index 张卡片并返回重渲染之后的新行对象
// （renderFoodChoices 会整表重建，旧的元素已经脱离文档）。
function openEditor(harness, index) {
    const list = harness.element("display-food-choice");
    editChoiceButton(list.children[index]).click();
    return harness.element("display-food-choice").children[index];
}

// 添加成功后输入框焦点要回到原处（列表整体重渲染过），
// 这曾经是坏的：对还没挂到文档上的元素调用 focus() 是空操作。
async function checkFocusIsRestored() {
    const harness = createHarness();
    await harness.settle();
    const row = openEditor(harness, 0);
    const input = metaInput(row, "aliases");
    input.value = "KFC-新增";
    metaAddButton(input).click();
    await harness.settle(5);

    const refreshedRow = harness.element("display-food-choice").children[0];
    assert.ok(
        refreshedRow.text().includes("KFC-新增"),
        "新别名没有渲染出来：" + refreshedRow.text()
    );
    assert.strictEqual(
        metaInput(refreshedRow, "aliases").focused,
        true,
        "添加成功后焦点要回到同一个输入框"
    );
    assert.ok(
        refreshedRow.classList.contains("choice-expanded"),
        "加完别名之后编辑器不该自己收起来"
    );
}

// 删除失败时按钮必须重新可用，否则这个 × 只能靠刷新页面才能再点。
async function checkFailedRemovalReenablesTheButton() {
    const harness = createHarness();
    await harness.settle();
    const row = openEditor(harness, 0);
    const chip = metaChip(row, "KFC");
    const button = metaChipRemoveButton(chip);

    harness.options.failAliasMutation = true;
    button.click();
    await harness.settle(3);

    assert.strictEqual(button.disabled, false, "删除失败后 × 必须恢复可点");
    assert.ok(
        harness.element("display-food-choice").children[0].text().includes("KFC"),
        "删除失败时标签块不能从界面消失"
    );
}

// 服务端已经删掉、只是列表刷新失败时，标签块要从界面移走，不能留下僵尸。
async function checkRemovalWithFailedRefreshRemovesTheChip() {
    const harness = createHarness();
    await harness.settle();
    const row = openEditor(harness, 0);
    const chip = metaChip(row, "KFC");

    harness.options.failRefresh = true;
    metaChipRemoveButton(chip).click();
    await harness.settle(3);

    assert.ok(
        chip.parentElement === null,
        "服务端已删除的标签块必须从界面移除"
    );
}

// 历史记录编辑器要同时能改食物和时间，并且时间按本地时区预填/回写。
async function checkHistoryEditorEditsFoodAndTime() {
    const harness = createHarness();
    await harness.settle();
    const row = harness.element("food-history").children[0];
    const editButton = row.descendants().find(
        (node) => node.tagName === "BUTTON" && node.textContent === "编辑"
    );
    assert.ok(editButton, "可编辑的历史记录应该有编辑按钮");
    editButton.click();

    const inputs = row.descendants().filter((node) => node.tagName === "INPUT");
    const foodInput = inputs.find((node) => node.type === "text");
    const timeInput = inputs.find((node) => node.type === "datetime-local");
    assert.ok(foodInput && timeInput, "编辑态要同时有食物和时间两个输入框");

    // 预填值必须和原记录指向同一分钟（UTC 存储 → 本地控件）。
    const original = new Date(STATE.history[0].selectedAt);
    const prefilled = new Date(timeInput.value);
    assert.strictEqual(
        Math.floor(prefilled.getTime() / 60000),
        Math.floor(original.getTime() / 60000),
        "时间输入框没有按本地时区预填：" + timeInput.value
    );

    const target = new Date();
    target.setDate(target.getDate() - 2);
    target.setHours(18, 45, 0, 0);
    const pad = (value) => ("0" + value).slice(-2);
    foodInput.value = "  时间也改了  ";
    timeInput.value = target.getFullYear() + "-" + pad(target.getMonth() + 1) + "-"
        + pad(target.getDate()) + "T" + pad(target.getHours()) + ":" + pad(target.getMinutes());

    row.descendants()
        .find((node) => node.tagName === "BUTTON" && node.textContent === "保存")
        .click();
    await harness.settle(4);

    const call = harness.historyUpdates[0];
    assert.ok(call, "保存没有调用 updateHistory");
    assert.strictEqual(call.food, "时间也改了", "食物名要去掉首尾空白");
    assert.strictEqual(
        call.selectedAt,
        target.toISOString(),
        "本地时间没有换算成 UTC：" + call.selectedAt
    );
}

// 只改食物名时不能顺手改掉时间戳：datetime-local 只到分钟，
// 重算会截掉秒和毫秒（夏令时回拨那天还可能落到另一个瞬间）。
async function checkHistoryEditorKeepsTimeWhenOnlyTheFoodChanges() {
    const harness = createHarness();
    await harness.settle();
    const original = STATE.history[0].selectedAt;
    const row = harness.element("food-history").children[0];
    row.descendants()
        .find((node) => node.tagName === "BUTTON" && node.textContent === "编辑")
        .click();

    const foodInput = row.descendants().find(
        (node) => node.tagName === "INPUT" && node.type === "text"
    );
    foodInput.value = "只改了名字";
    row.descendants()
        .find((node) => node.tagName === "BUTTON" && node.textContent === "保存")
        .click();
    await harness.settle(4);

    const call = harness.historyUpdates[0];
    assert.ok(call, "保存没有调用 updateHistory");
    assert.strictEqual(call.food, "只改了名字");
    assert.strictEqual(call.selectedAt, original, "没动时间却被改写了时间戳");
}

// 有菜品的店铺点「记录一次用餐」：选择器里同时列出餐厅本身和每道菜；
// 选餐厅写餐厅名，选菜品写菜名，两种都带同一个店铺 id。
async function checkMealPickerListsRestaurantAndDishes() {
    const harness = createHarness();
    await harness.settle();
    harness.sandbox.window.location.hash = "#shops/9";
    harness.sandbox.renderRoute();

    const recordButton = harness.element("record-shop");
    recordButton.dispatch("click", { currentTarget: recordButton });
    await harness.settle(3);

    const dialog = harness.element("meal-dialog");
    assert.strictEqual(dialog.open, true, "有菜品的店铺点「记录一次用餐」要打开选择器");
    assert.strictEqual(harness.element("meal-shop").textContent, "肯德基");
    const options = harness.element("meal-options").children;
    assert.strictEqual(options.length, 3, "选择器要列出餐厅和两道菜");
    assert.ok(
        options[0].text().includes("餐厅") && options[0].text().includes("肯德基"),
        "第一项应是餐厅本身：" + options[0].text()
    );
    assert.ok(
        options.some((option) => option.text().includes("香辣鸡腿堡")
            && option.text().includes("好吃")),
        "要列出好吃菜品及评价：" + harness.element("meal-options").text()
    );
    assert.ok(
        options.some((option) => option.text().includes("原味鸡")
            && option.text().includes("不好吃")),
        "要列出不好吃菜品及评价：" + harness.element("meal-options").text()
    );
    assert.strictEqual(harness.historyAdds.length, 0, "只打开选择器时不应直接写历史");

    options[0].click();
    harness.element("save-meal").click();
    await harness.settle(4);
    assert.strictEqual(dialog.open, false, "记录完成后选择器要关闭");
    assert.deepStrictEqual(
        harness.historyAdds[0], { food: "肯德基", shopId: 9 },
        "选餐厅要写餐厅名并带上店铺 id"
    );
    assert.ok(harness.element("food-history").text().includes("肯德基"));

    recordButton.dispatch("click", { currentTarget: recordButton });
    await harness.settle(3);
    const dishOption = harness.element("meal-options").children
        .find((option) => option.text().includes("香辣鸡腿堡"));
    assert.ok(dishOption, "重新打开选择器后仍应有菜品选项");
    dishOption.click();
    harness.element("save-meal").click();
    await harness.settle(4);
    assert.deepStrictEqual(
        harness.historyAdds[1], { food: "香辣鸡腿堡", shopId: 9 },
        "选菜品要写菜名并带上同一个店铺 id"
    );
    assert.strictEqual(dialog.open, false, "选完菜品后选择器要关闭");
    assert.ok(harness.element("food-history").text().includes("香辣鸡腿堡"));
}

// 首页确认走同一个选择器：有菜品的店先选餐厅或菜品，不直接写历史。
async function checkHomeConfirmUsesMealPicker() {
    const harness = createHarness();
    await harness.settle();
    harness.sandbox.selectFoodChoice("肯德基");
    const confirmButton = harness.element("confirm-choice-btn");
    confirmButton.click();
    await harness.settle(4);

    const dialog = harness.element("meal-dialog");
    assert.strictEqual(dialog.open, true, "首页确认也要打开用餐选择器");
    assert.strictEqual(harness.element("meal-shop").textContent, "肯德基");
    const options = harness.element("meal-options").children;
    assert.strictEqual(options.length, 3);
    const dishOption = options.find((option) => option.text().includes("香辣鸡腿堡"));
    assert.ok(dishOption, "首页选择器里也应能看到菜品");
    dishOption.click();
    harness.element("save-meal").click();
    await harness.settle(4);

    assert.deepStrictEqual(
        harness.historyAdds[0], { food: "香辣鸡腿堡", shopId: 9 },
        "首页选菜品要写菜名并带上店铺 id"
    );
    assert.strictEqual(dialog.open, false, "首页记录完成后选择器要关闭");
    assert.strictEqual(confirmButton.disabled, false, "确认按钮要恢复可点");
    assert.strictEqual(harness.element("selection-actions").hidden, true);
}

// 没有菜品的店铺：直接记录餐厅本身，不打开空的选择器。
async function checkNoDishShopRecordsDirectly() {
    const harness = createHarness();
    await harness.settle();
    harness.sandbox.selectFoodChoice("麦当劳");
    harness.element("confirm-choice-btn").click();
    await harness.settle(4);

    assert.strictEqual(harness.element("meal-dialog").open, true, "没有菜品也可填写临时菜品和备注");
    harness.element("save-meal").click();
    await harness.settle(4);
    assert.strictEqual(harness.element("meal-dialog").open, false);
    assert.deepStrictEqual(
        harness.historyAdds[0], { food: "麦当劳", shopId: 10 },
        "没有菜品的店要直接记录餐厅名并带上店铺 id"
    );
    assert.ok(harness.element("food-history").text().includes("麦当劳"));
    assert.strictEqual(harness.element("selection-actions").hidden, true);
}

async function checkHistoryRowShowsDishAndShop() {
    const selectedAt = new Date().toISOString();
    const harness = createHarness({
        state: {
            choices: CHOICES,
            history: [{
                id: "dish-row", shopId: 9, food: "香辣鸡腿", selectedAt,
                editable: true, deletable: true
            }]
        }
    });
    await harness.settle();
    const details = harness.element("food-history").children[0].descendants()
        .find((node) => node.classList.contains("history-details"));
    assert.ok(details, "历史记录要有详情文本");
    assert.ok(
        details.text().includes("香辣鸡腿 · 肯德基 · "),
        "菜品历史要同时显示菜名和餐厅名：" + details.text()
    );

    const sameName = createHarness({
        state: {
            choices: CHOICES,
            history: [{
                id: "shop-row", shopId: 9, food: "肯德基", selectedAt,
                editable: true, deletable: true
            }]
        }
    });
    await sameName.settle();
    const shopDetails = sameName.element("food-history").children[0].descendants()
        .find((node) => node.classList.contains("history-details"));
    assert.ok(
        !shopDetails.text().includes("肯德基 · 肯德基"),
        "餐厅历史不能重复显示两次餐厅名：" + shopDetails.text()
    );
}

// 编辑历史只改菜名时仍要回传原 shopId，否则记录会从所属店铺上掉下来。
async function checkHistoryEditPreservesShopId() {
    const harness = createHarness({
        state: {
            choices: CHOICES,
            history: [{
                id: "h-dish",
                shopId: 9,
                food: "香辣鸡腿堡",
                selectedAt: RECENT_WITH_MILLIS.toISOString(),
                editable: true,
                deletable: true
            }]
        }
    });
    await harness.settle();
    const row = harness.element("food-history").children[0];
    row.descendants()
        .find((node) => node.tagName === "BUTTON" && node.textContent === "编辑")
        .click();
    const foodInput = row.descendants().find(
        (node) => node.tagName === "INPUT" && node.type === "text"
    );
    foodInput.value = "香辣鸡腿堡（加辣）";
    row.descendants()
        .find((node) => node.tagName === "BUTTON" && node.textContent === "保存")
        .click();
    await harness.settle(4);

    const call = harness.historyUpdates[0];
    assert.ok(call, "保存没有调用 updateHistory");
    assert.strictEqual(call.food, "香辣鸡腿堡（加辣）");
    assert.strictEqual(call.shopId, 9, "编辑历史必须带上原 shopId");
    const refreshed = harness.element("food-history").children[0];
    assert.ok(refreshed.text().includes("香辣鸡腿堡（加辣）"));
    assert.ok(
        refreshed.descendants().some((node) =>
            node.tagName === "BUTTON" && node.classList.contains("link")),
        "改菜名后历史记录仍应链接到原店铺"
    );
}

// 首页最近吃过对菜品记录补齐餐厅名，餐厅记录不重复店名，并仍按 shopId 链接到店铺。
async function checkRecentListShowsRecordFoodAndLinksShop() {
    const harness = createHarness({
        state: {
            choices: CHOICES,
            history: [{
                id: "h-dish",
                shopId: 9,
                food: "香辣鸡腿堡",
                selectedAt: RECENT_WITH_MILLIS.toISOString(),
                editable: true,
                deletable: true
            }, {
                id: "h-shop",
                shopId: 9,
                food: "肯德基",
                selectedAt: RECENT_WITH_MILLIS.toISOString(),
                editable: true,
                deletable: true
            }]
        }
    });
    const opened = [];
    harness.sandbox.openShop = (id) => { opened.push(id); };
    await harness.settle();

    const recent = harness.element("recent");
    const dishRow = recent.children[0];
    const shopRow = recent.children[1];
    assert.ok(dishRow.text().includes("香辣鸡腿堡 · 肯德基"), "菜品记录要同时显示菜名和店名：" + dishRow.text());
    assert.ok(shopRow.text().includes("肯德基"), "餐厅记录要显示店名：" + shopRow.text());
    assert.ok(!shopRow.text().includes("肯德基 · 肯德基"), "餐厅记录不能重复显示两次店名：" + shopRow.text());
    const button = dishRow.descendants().find((node) => node.tagName === "BUTTON");
    assert.ok(button, "最近吃过的记录要有可点击的店铺链接");
    button.click();
    assert.deepStrictEqual(opened, [9], "最近吃过的记录要按 shopId 打开所属店铺");
}

async function checkImportPreviewDescriptions() {
    const harness = createHarness();
    await harness.settle();
    const summaryEl = harness.element("import-summary");
    const previewEl = harness.element("import-preview");

    // v4 有覆盖损失且包含晚于备份导出时间的本机记录。
    harness.sandbox.showImportPreview({
        payload: { schemaVersion: 4, exportedAt: "2026-12-24T12:00:00.000Z", shops: [], history: [] },
        preview: {
            summary: {
                choiceCount: 3, existingChoiceCount: 2, aliasCount: 1, locationCount: 2, tagCount: 1,
                dishCount: 4, commentCount: 2, dishConflicts: 1,
                historyCount: 5, historyIdConflictCount: 1, invalidCount: 0, duplicateCount: 0,
                backupExportedAt: "2026-12-24T12:00:00.000Z",
                localChoiceCount: 3, localHistoryCount: 7, localDishCount: 6,
                localLatestHistoryAt: "2026-12-25T04:00:00.000Z",
                replaceRemovedChoiceCount: 1, replaceRemovedHistoryCount: 2, replaceNewerHistoryCount: 1
            }
        }
    });
    assert.strictEqual(previewEl.hidden, false);
    const v4LossText = summaryEl.textContent;
    assert.ok(v4LossText.includes("备份内容：店铺 3 家（与本机同名 2 家"), v4LossText);
    assert.ok(v4LossText.includes("合并导入：仅合并新增店铺/别名/地点/标签与不重复 ID 的历史；菜品冲突 1 道（保留本地）"), v4LossText);
    assert.ok(v4LossText.includes("覆盖导入：备份导出时间 "), v4LossText);
    assert.ok(v4LossText.includes("本机最新历史 "), v4LossText);
    assert.ok(v4LossText.includes("会移除本机 1 家店、2 条历史（其中 1 条晚于备份导出时间）"), v4LossText);

    // v4 无覆盖损失。
    harness.sandbox.showImportPreview({
        payload: { schemaVersion: 4, exportedAt: "2026-12-24T12:00:00.000Z", shops: [], history: [] },
        preview: {
            summary: {
                choiceCount: 2, existingChoiceCount: 2, aliasCount: 0, locationCount: 0, tagCount: 0,
                dishCount: 1, commentCount: 0, dishConflicts: 0,
                historyCount: 2, historyIdConflictCount: 0, invalidCount: 0, duplicateCount: 0,
                backupExportedAt: "2026-12-24T12:00:00.000Z",
                localChoiceCount: 2, localHistoryCount: 2, localDishCount: 1,
                localLatestHistoryAt: "2026-12-24T10:00:00.000Z",
                replaceRemovedChoiceCount: 0, replaceRemovedHistoryCount: 0, replaceNewerHistoryCount: 0
            }
        }
    });
    const v4CleanText = summaryEl.textContent;
    assert.ok(v4CleanText.includes("不会移除本机现有店铺或历史"), v4CleanText);
    assert.ok(!v4CleanText.includes("；会移除本机"), v4CleanText);

    // 存在 migrationWarnings 时预览区与完成提示均需展示。
    harness.sandbox.showImportPreview({
        payload: { schemaVersion: 4, exportedAt: "2026-12-24T12:00:00.000Z", shops: [], history: [] },
        preview: {
            summary: {
                choiceCount: 1, existingChoiceCount: 1, aliasCount: 0, locationCount: 0, tagCount: 0,
                dishCount: 0, commentCount: 0, dishConflicts: 0,
                historyCount: 1, historyIdConflictCount: 0, invalidCount: 0, duplicateCount: 0,
                backupExportedAt: "2026-12-24T12:00:00.000Z",
                localChoiceCount: 1, localHistoryCount: 1, localDishCount: 0,
                localLatestHistoryAt: "2026-12-24T10:00:00.000Z",
                replaceRemovedChoiceCount: 0, replaceRemovedHistoryCount: 0, replaceNewerHistoryCount: 0,
                migrationWarnings: ["历史记录「手擀面」未找到同名菜品"]
            }
        }
    });
    assert.ok(summaryEl.textContent.includes("迁移提示：1 条"), summaryEl.textContent);
    const warnedMsg = harness.sandbox.importSummaryMessage("replace", {
        choiceCount: 1, insertedDishes: 0, dishConflicts: 0, historyCount: 1,
        migrationWarnings: ["历史记录「手擀面」未找到同名菜品"]
    }, 4);
    assert.ok(warnedMsg.includes("迁移提示 1 条"), warnedMsg);

    // v2 缺菜品且无 exportedAt。
    harness.sandbox.showImportPreview({
        payload: { schemaVersion: 2, choices: [], history: [] },
        preview: {
            summary: {
                choiceCount: 2, existingChoiceCount: 1, aliasCount: 0, locationCount: 0, tagCount: 0,
                dishCount: 0, commentCount: 0, dishConflicts: 0,
                historyCount: 1, historyIdConflictCount: 0, invalidCount: 0, duplicateCount: 0,
                backupExportedAt: null,
                localChoiceCount: 2, localHistoryCount: 2, localDishCount: 5,
                localLatestHistoryAt: "2026-12-25T04:00:00.000Z",
                replaceRemovedChoiceCount: 1, replaceRemovedHistoryCount: 1, replaceNewerHistoryCount: 0
            }
        }
    });
    const v2Text = summaryEl.textContent;
    assert.ok(v2Text.includes("不含菜品（v2 旧版备份）"), v2Text);
    assert.ok(!v2Text.includes("菜品冲突"), v2Text);
    assert.ok(v2Text.includes("备份不含导出时间"), v2Text);
    assert.ok(v2Text.includes("旧版备份不含菜品，会移除本机 5 道菜"), v2Text);

    // 空备份。
    harness.sandbox.showImportPreview({
        payload: { schemaVersion: 4, exportedAt: "2026-12-24T12:00:00.000Z", shops: [], history: [] },
        preview: {
            summary: {
                choiceCount: 0, existingChoiceCount: 0, aliasCount: 0, locationCount: 0, tagCount: 0,
                dishCount: 0, commentCount: 0, dishConflicts: 0,
                historyCount: 0, historyIdConflictCount: 0, invalidCount: 0, duplicateCount: 0,
                backupExportedAt: "2026-12-24T12:00:00.000Z",
                localChoiceCount: 2, localHistoryCount: 2, localDishCount: 5,
                localLatestHistoryAt: "2026-12-25T04:00:00.000Z",
                replaceRemovedChoiceCount: 2, replaceRemovedHistoryCount: 2, replaceNewerHistoryCount: 1
            }
        }
    });
    assert.ok(summaryEl.textContent.includes("空备份不会覆盖本机数据"), summaryEl.textContent);
    assert.strictEqual(harness.element("replace-import-btn").disabled, true, "空备份应禁用覆盖导入按钮");

    let confirmCalled = false;
    harness.sandbox.window.confirm = () => { confirmCalled = true; return true; };
    await harness.sandbox.applyPendingImport("replace");
    assert.strictEqual(confirmCalled, false, "空备份不应弹出覆盖确认框");
    assert.ok(harness.element("app-status").textContent.includes("备份中没有数据"), harness.element("app-status").textContent);

    // importSummaryMessage 按版本与模式拆分文案。
    const v2Msg = harness.sandbox.importSummaryMessage("merge", {
        choiceCount: 2, insertedDishes: 0, dishConflicts: 0, historyCount: 1
    }, 2);
    assert.ok(v2Msg.includes("未包含菜品") && !v2Msg.includes("保留本地冲突"), v2Msg);

    const v4ReplaceMsg = harness.sandbox.importSummaryMessage("replace", {
        choiceCount: 2, insertedDishes: 3, dishConflicts: 0, historyCount: 1, snapshot: "2026-12-26T08:00:00.000Z"
    }, 4);
    assert.ok(v4ReplaceMsg.includes("导入菜品 3 道") && !v4ReplaceMsg.includes("保留本地冲突"), v4ReplaceMsg);

    const v4MergeMsg = harness.sandbox.importSummaryMessage("merge", {
        choiceCount: 2, insertedDishes: 1, dishConflicts: 2, historyCount: 1
    }, 4);
    assert.ok(v4MergeMsg.includes("新增菜品 1 道，保留本地冲突 2 道"), v4MergeMsg);

    // 本地数据变更后，旧的导入预览应被清空。
    harness.sandbox.showImportPreview({
        payload: { schemaVersion: 4, exportedAt: "2026-12-24T12:00:00.000Z", shops: [], history: [] },
        preview: {
            summary: {
                choiceCount: 1, existingChoiceCount: 1, aliasCount: 0, locationCount: 0, tagCount: 0,
                dishCount: 1, commentCount: 0, dishConflicts: 0,
                historyCount: 0, historyIdConflictCount: 0, invalidCount: 0, duplicateCount: 0,
                backupExportedAt: "2026-12-24T12:00:00.000Z",
                localChoiceCount: 1, localHistoryCount: 0, localDishCount: 1,
                localLatestHistoryAt: null,
                replaceRemovedChoiceCount: 0, replaceRemovedHistoryCount: 0, replaceNewerHistoryCount: 0
            }
        }
    });
    assert.strictEqual(previewEl.hidden, false);
    await harness.sandbox.runAction(async () => ({ ok: true }), "已写入");
    assert.strictEqual(previewEl.hidden, true, "本地数据变更后应清空过期导入预览");
    assert.ok(harness.element("app-status").textContent.includes("请重新选择备份文件预览"));

    // 改名时迁移展开态与元信息草稿。
    const renameKey = "9|肯德基";
    const renameNewKey = "9|新肯德基";
    harness.sandbox.state.expandedChoices[renameKey] = true;
    harness.sandbox.state.metaDrafts[renameKey + "|aliases"] = "KFC-new";
    harness.sandbox.migrateChoiceState(renameKey, renameNewKey);
    assert.strictEqual(harness.sandbox.state.expandedChoices[renameKey], undefined);
    assert.strictEqual(harness.sandbox.state.expandedChoices[renameNewKey], true);
    assert.strictEqual(harness.sandbox.state.metaDrafts[renameKey + "|aliases"], undefined);
    assert.strictEqual(harness.sandbox.state.metaDrafts[renameNewKey + "|aliases"], "KFC-new");
}

// 排行榜条形图：条宽按相对最高次数缩放，段位选择（前 10 / 前 20 / 全部）真的切片。
function rankingState() {
    const history = [];
    for (let rank = 1; rank <= 12; rank += 1) {
        for (let picked = 0; picked < 13 - rank; picked += 1) {
            history.push({
                id: "rank" + rank + "-" + picked,
                food: "食物" + rank,
                selectedAt: RECENT_WITH_MILLIS.toISOString(),
                editable: true,
                deletable: true
            });
        }
    }
    return { choices: [], history: history };
}

function rankingBars(harness) {
    return harness.element("food-ranking").children.map((item) =>
        item.descendants().find((node) => node.classList.contains("ranking-bar")).style.width
    );
}

async function checkRankingChart() {
    const harness = createHarness({ state: rankingState() });
    await harness.settle();

    const ranking = harness.element("food-ranking");
    // 食物1 出现 12 次（最高），食物12 出现 1 次；总计 78 次。
    assert.strictEqual(ranking.children.length, 10, "默认应该只显示前 10 条");
    assert.strictEqual(harness.element("ranking-note").textContent,
        "共 12 项，显示前 10 项（按确认次数排序）。");
    assert.deepStrictEqual(rankingBars(harness).slice(0, 2), ["100%", "92%"]);
    assert.ok(ranking.text().includes("12 次 · 15%"), "第一名占比不对：" + ranking.text());
    assert.ok(ranking.text().includes("11 次 · 14%"), "第二名占比不对：" + ranking.text());
    assert.strictEqual(harness.element("total-count").textContent, 78);

    harness.rankingFilters[1].click(); // 前 20
    assert.strictEqual(ranking.children.length, 12);
    assert.strictEqual(harness.element("ranking-note").textContent, "共 12 项，已全部列出。");

    harness.rankingFilters[2].click(); // 全部
    assert.strictEqual(ranking.children.length, 12);
    assert.strictEqual(harness.rankingFilters[2].getAttribute("aria-pressed"), "true");
    assert.strictEqual(harness.rankingFilters[0].getAttribute("aria-pressed"), "false");

    harness.rankingFilters[0].click(); // 回到前 10
    assert.strictEqual(ranking.children.length, 10);
    assert.ok(harness.rankingFilters[0].classList.contains("active"));
    assert.ok(!harness.rankingFilters[2].classList.contains("active"));

    const emptyHarness = createHarness({ state: { choices: [], history: [] } });
    await emptyHarness.settle();
    assert.ok(
        emptyHarness.element("food-ranking").text().includes("还没有足够的数据"),
        "没有历史时排行榜要有空状态：" + emptyHarness.element("food-ranking").text()
    );
    assert.strictEqual(emptyHarness.element("ranking-note").textContent, "");

    // 同名已删/未关联记录与孤儿 shopId 的排行区分。
    const mixedHarness = createHarness({
        state: {
            choices: CHOICES,
            history: [
                { id: "r1", shopId: 9, food: "肯德基", selectedAt: RECENT_WITH_MILLIS.toISOString(), editable: true, deletable: true },
                { id: "r2", shopId: null, food: "肯德基", selectedAt: RECENT_WITH_MILLIS.toISOString(), editable: true, deletable: true },
                { id: "r3", shopId: 999, food: "孤儿菜甲", selectedAt: RECENT_WITH_MILLIS.toISOString(), editable: true, deletable: true },
                { id: "r4", shopId: 999, food: "孤儿菜乙", selectedAt: RECENT_WITH_MILLIS.toISOString(), editable: true, deletable: true }
            ]
        }
    });
    await mixedHarness.settle();
    const mixedRanking = mixedHarness.sandbox.buildRanking();
    assert.deepStrictEqual(
        Array.from(mixedRanking, (entry) => entry.food),
        ["肯德基", "孤儿菜乙", "孤儿菜甲", "肯德基（已删或未关联）"]
    );
    assert.strictEqual(mixedHarness.sandbox.formatHistoryDate("not-a-date"), "时间无效");

    // 首页搜索结果展示命中菜品时带「菜品 」前缀。
    mixedHarness.element("food-search-input").value = "香辣鸡腿堡";
    mixedHarness.element("food-search-input").dispatch("input");
    assert.ok(
        mixedHarness.element("food-search-results").text().includes("菜品 香辣鸡腿堡"),
        mixedHarness.element("food-search-results").text()
    );

    // 菜品名按码点校验（40 个 emoji 合法，41 个拒绝）。
    const dishNameInput = mixedHarness.element("dish-name");
    dishNameInput.value = "🍔".repeat(40);
    mixedHarness.sandbox.checkDishName();
    assert.strictEqual(dishNameInput.customValidity, "");
    dishNameInput.value = "🍔".repeat(41);
    mixedHarness.sandbox.checkDishName();
    assert.ok(dishNameInput.customValidity.includes("40"));

    // index.html 统计标签与 dish-name maxlength。
    const html = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");
    assert.ok(html.includes('<span>去重项数</span>'), "统计卡片应使用「去重项数」");
    const dishNameMarkup = html.match(/<input id="dish-name"[^>]*>/);
    assert.ok(dishNameMarkup && !dishNameMarkup[0].includes("maxlength="), "dish-name 不应再使用 UTF-16 maxlength");

    // 校验成功后也应清空 importFileInput.value。
    mixedHarness.sandbox.AppApi.previewImport = async () => ({
        payload: { schemaVersion: 4, exportedAt: "2026-12-24T12:00:00.000Z", shops: [], history: [] },
        preview: {
            summary: {
                choiceCount: 1, existingChoiceCount: 1, aliasCount: 0, locationCount: 0, tagCount: 0,
                dishCount: 0, commentCount: 0, dishConflicts: 0,
                historyCount: 0, historyIdConflictCount: 0, invalidCount: 0, duplicateCount: 0,
                backupExportedAt: "2026-12-24T12:00:00.000Z",
                localChoiceCount: 1, localHistoryCount: 0, localDishCount: 0,
                localLatestHistoryAt: null,
                replaceRemovedChoiceCount: 0, replaceRemovedHistoryCount: 0, replaceNewerHistoryCount: 0
            }
        }
    });
    const fileInput = mixedHarness.element("import-file-input");
    fileInput.files = [{ name: "backup.json" }];
    fileInput.value = "backup.json";
    await mixedHarness.sandbox.handleImportFile();
    assert.strictEqual(fileInput.value, "", "校验成功后应清空 importFileInput.value");
}

// 数据备份：导出和选择文件必须是同款真按钮；隐藏的文件输入只做数据管道，
// 不能再让原生「未选择文件」控件或伪装成按钮的 label 出现在界面里。
function checkBackupMarkup() {
    const html = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");
    const css = fs.readFileSync(path.join(__dirname, "..", "main.css"), "utf8");

    assert.ok(
        html.includes('<button id="export-data-btn" class="backup-button" type="button">导出 JSON</button>'),
        "导出按钮没有使用统一的 .backup-button 样式"
    );
    assert.ok(
        html.includes('<button id="import-data-btn" class="backup-button" type="button">选择备份文件</button>'),
        "选择备份文件应该是和导出同款的按钮"
    );
    assert.ok(
        !html.includes('class="file-button"'),
        "选择文件不该再用伪装成按钮的 label"
    );

    const fileInput = html.match(/<input id="import-file-input"[^>]*>/);
    assert.ok(fileInput, "隐藏的文件输入框不见了");
    assert.ok(
        fileInput[0].includes('tabindex="-1"'),
        "隐藏的文件输入不能出现在键盘 Tab 顺序里"
    );
    assert.ok(
        fileInput[0].includes('aria-hidden="true"'),
        "隐藏的文件输入对屏幕阅读器应该是透明的"
    );

    assert.ok(css.includes(".backup-button"), "缺少 .backup-button 样式");
    assert.ok(!css.includes(".file-button"), "旧的 .file-button 样式应该删掉");
}

// 「选择备份文件」按钮要真的触发隐藏 input 的 click；否则点按钮没反应。
async function checkImportButtonOpensPicker() {
    const harness = createHarness();
    await harness.settle();
    const fileInput = harness.element("import-file-input");
    let clicks = 0;
    fileInput.addEventListener("click", () => { clicks += 1; });

    harness.element("import-data-btn").click();
    assert.strictEqual(clicks, 1, "点击「选择备份文件」应该打开文件选择器");
}

// 历史记录夹具：记录用「几天前」描述，测试不依赖真实日历日期。
// 默认（近 7 天）的范围从今天 0 点往前数六天，所以 3 天前在范围内、10 天前不在。
function historyState(entries) {
    return {
        choices: [],
        history: entries.map((entry, index) => ({
            id: "hist" + index,
            food: entry.food,
            selectedAt: new Date(Date.now() - entry.daysAgo * 86400000).toISOString(),
            editable: true,
            deletable: true
        }))
    };
}

// 历史页静态结构：筛选组在列表上方，说明夹在两者之间，「显示更多」在列表下方。
// DOM 桩会自动创建缺失的 id，所以只有读源文件的断言能抓住「index.html 漏写」。
function checkHistoryMarkup() {
    const html = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");
    const css = fs.readFileSync(path.join(__dirname, "..", "main.css"), "utf8");
    const filters = html.indexOf('id="history-filters"');
    const note = html.indexOf('id="history-note"');
    const list = html.indexOf('id="food-history"');
    const more = html.indexOf('id="history-more"');

    assert.ok(filters !== -1, "历史范围筛选组（#history-filters）不见了");
    assert.ok(note !== -1, "历史条数说明（#history-note）不见了");
    assert.ok(list !== -1, "历史列表（#food-history）不见了");
    assert.ok(more !== -1, "「显示更多」容器（#history-more）不见了");
    assert.ok(filters < note && note < list && list < more, "历史页控件的顺序不对");

    const controls = html.slice(filters, html.indexOf("</section>", filters));
    [7, 30, 0].forEach((days) => {
        assert.ok(
            controls.includes('data-days="' + days + '"'),
            "缺少 data-days=\"" + days + "\" 的范围按钮"
        );
    });
    assert.ok(
        controls.includes('class="history-filter active"')
            && controls.includes('data-days="7" aria-pressed="true"'),
        "默认应该选中近 7 天"
    );
    assert.ok(
        controls.includes('id="history-more-btn"'),
        "「显示更多」容器里要有按钮"
    );

    // 作者样式里的 display:flex 会压过 [hidden]，必须显式补规则。
    assert.ok(
        css.includes(".history-filters[hidden]"),
        "缺少 .history-filters[hidden] { display: none }，加载失败时筛选组藏不住"
    );
    assert.ok(
        css.includes(".history-more[hidden]"),
        "缺少 .history-more[hidden] { display: none }，展开完最后一批后按钮还会占位"
    );
}

// 范围筛选：默认近 7 天，切 30 天/全部时列表和说明跟着变；
// 统计、排行、趋势必须始终按全部历史计算。
async function checkHistoryRangeFilter() {
    const harness = createHarness({
        state: historyState([
            { food: "今天的", daysAgo: 0 },
            { food: "三天前", daysAgo: 3 },
            { food: "十天前", daysAgo: 10 },
            { food: "四十天前", daysAgo: 40 }
        ])
    });
    await harness.settle();

    const list = harness.element("food-history");
    const note = harness.element("history-note");
    assert.strictEqual(list.children.length, 2, "默认近 7 天应只显示两条：" + list.text());
    assert.ok(list.text().includes("今天的") && list.text().includes("三天前"));
    assert.ok(!list.text().includes("十天前"), "近 7 天不该出现十天前的记录");
    assert.strictEqual(note.textContent, "近 7 天：共 2 条，已全部显示。");
    assert.strictEqual(harness.element("history-more").hidden, true);

    assert.strictEqual(harness.element("total-count").textContent, 4, "统计不该被筛选影响");
    assert.strictEqual(
        harness.element("trend-summary").textContent,
        "近 7 天：2 次　|　近 30 天：3 次",
        "趋势仍按全部历史计算"
    );

    harness.historyFilters[1].click(); // 近 30 天
    assert.strictEqual(harness.element("food-history").children.length, 3);
    assert.ok(harness.element("food-history").text().includes("十天前"));
    assert.strictEqual(note.textContent, "近 30 天：共 3 条，已全部显示。");
    assert.ok(harness.historyFilters[1].classList.contains("active"));
    assert.strictEqual(harness.historyFilters[1].getAttribute("aria-pressed"), "true");
    assert.strictEqual(harness.historyFilters[0].getAttribute("aria-pressed"), "false");

    harness.historyFilters[2].click(); // 全部
    assert.strictEqual(harness.element("food-history").children.length, 4);
    assert.strictEqual(note.textContent, "全部：共 4 条，已全部显示。");
    assert.ok(harness.element("food-history").text().includes("四十天前"));

    harness.historyFilters[0].click(); // 回到近 7 天
    assert.strictEqual(harness.element("food-history").children.length, 2);
    assert.ok(harness.historyFilters[0].classList.contains("active"));
    assert.ok(!harness.historyFilters[2].classList.contains("active"));
}

// 分批加载：首屏 20 条，每次「显示更多」追加 20 条；切换范围重置回 20 条。
// 隐藏最后一个按钮前要把焦点交回筛选按钮，否则键盘用户会掉到 body 上。
async function checkHistoryBatches() {
    const entries = [];
    for (let index = 0; index < 45; index += 1) {
        entries.push({ food: "测试" + index, daysAgo: 0 });
    }
    const harness = createHarness({ state: historyState(entries) });
    await harness.settle();

    const list = () => harness.element("food-history");
    const more = harness.element("history-more");
    const moreButton = harness.element("history-more-btn");
    const note = harness.element("history-note");

    assert.strictEqual(list().children.length, 20, "首屏应只渲染 20 条");
    assert.strictEqual(note.textContent, "近 7 天：共 45 条，当前显示 20 条。");
    assert.strictEqual(more.hidden, false, "还有剩余时必须显示「显示更多」");
    assert.strictEqual(moreButton.textContent, "显示更多（还有 25 条）");
    assert.strictEqual(list().children[0].dataset.id, "hist0");
    assert.strictEqual(list().children[19].dataset.id, "hist19");

    moreButton.click();
    assert.strictEqual(list().children.length, 40, "第二批应该追加到 40 条");
    assert.strictEqual(list().children[20].dataset.id, "hist20", "第二十条之后要是第 21 条");
    assert.strictEqual(moreButton.textContent, "显示更多（还有 5 条）");

    moreButton.focus();
    moreButton.click();
    assert.strictEqual(list().children.length, 45, "最后一批应该补满 45 条");
    assert.strictEqual(note.textContent, "近 7 天：共 45 条，已全部显示。");
    assert.strictEqual(more.hidden, true, "全部显示后容器必须隐藏，不能留下空隙");
    assert.strictEqual(
        harness.historyFilters[0].focused,
        true,
        "按钮消失后焦点要交回当前筛选按钮"
    );
    assert.strictEqual(harness.sandbox.document.activeElement, harness.historyFilters[0]);

    harness.historyFilters[2].click(); // 全部
    assert.strictEqual(list().children.length, 20, "切换范围后要回到首批 20 条");
    assert.strictEqual(note.textContent, "全部：共 45 条，当前显示 20 条。");
    assert.strictEqual(more.hidden, false);
    assert.strictEqual(moreButton.textContent, "显示更多（还有 25 条）");
}

// 空状态分两种：完全没有记录，以及选中的范围里没有记录。
// 后者要引导用户切到「全部」，而且「清空记录」仍然可用。
async function checkHistoryEmptyStates() {
    const ranged = createHarness({
        state: historyState([{ food: "很久以前", daysAgo: 40 }])
    });
    await ranged.settle();

    assert.strictEqual(
        ranged.element("food-history").text(),
        "近 7 天没有记录。切换到「全部」查看更早的记录。"
    );
    assert.strictEqual(ranged.element("history-note").textContent, "近 7 天：共 0 条。");
    assert.strictEqual(ranged.element("history-more").hidden, true);
    assert.strictEqual(
        ranged.element("clear-history-btn").disabled,
        false,
        "范围为空不等于没有历史，「清空记录」要保持可用"
    );

    ranged.historyFilters[2].click(); // 全部
    assert.strictEqual(ranged.element("food-history").children.length, 1);
    assert.ok(ranged.element("food-history").text().includes("很久以前"));

    const empty = createHarness({ state: { choices: [], history: [] } });
    await empty.settle();
    assert.strictEqual(empty.element("history-note").textContent, "");
    assert.ok(empty.element("food-history").text().includes("还没有选择记录"));
    assert.strictEqual(empty.element("history-more").hidden, true);
}

// 加载失败时筛选组、说明和「显示更多」都要收起；点击筛选不能把
// 「无法连接」的错误文案覆盖成空状态。恢复后控件要重新出现。
async function checkHistoryControlsHiddenOnLoadFailure() {
    const harness = createHarness();
    await harness.settle();
    assert.strictEqual(harness.element("history-filters").hidden, false);

    harness.sandbox.AppApi.initialize = async () => {
        throw new Error("连不上");
    };
    harness.element("retry-load-btn").dispatch("click");
    await harness.settle(6);

    assert.strictEqual(harness.element("history-filters").hidden, true);
    assert.strictEqual(harness.element("history-note").textContent, "");
    assert.strictEqual(harness.element("history-more").hidden, true);
    assert.ok(harness.element("food-history").text().includes("无法连接"));

    harness.historyFilters[1].click();
    assert.ok(
        harness.element("food-history").text().includes("无法连接"),
        "加载失败时点击筛选不能覆盖错误状态"
    );

    harness.sandbox.AppApi.initialize = async () => JSON.parse(JSON.stringify(STATE));
    harness.element("retry-load-btn").dispatch("click");
    await harness.settle(6);
    assert.strictEqual(harness.element("history-filters").hidden, false);
    assert.ok(harness.element("food-history").text().includes("肯德基"));
}

// 当前筛选没变时，重渲染不该反复重写 aria-live 说明。
async function checkHistoryNoteIsNotRewrittenUnnecessarily() {
    const harness = createHarness();
    await harness.settle();
    const note = harness.element("history-note");
    let writes = 0;
    let value = note.textContent;
    Object.defineProperty(note, "textContent", {
        get() { return value; },
        set(next) { writes += 1; value = next; },
        configurable: true
    });

    harness.historyFilters[0].click();
    assert.strictEqual(writes, 0, "内容没变就不该重写 live region，实际写了 " + writes + " 次");

    harness.historyFilters[2].click();
    assert.strictEqual(writes, 1, "范围变化时说明要更新");
    assert.ok(value.startsWith("全部："));
}

// 店铺列表默认折叠：卡片上只有名字、只读的别名/地点/标签预览和一个「编辑」按钮。
// 这条同时守住"整页都是空输入框"的老问题：折叠态一个 input 都不该有。
async function checkChoicesAreCollapsedByDefault() {
    const harness = createHarness();
    await harness.settle();
    const display = harness.element("display-food-choice");

    assert.strictEqual(display.children.length, CHOICES.length);
    display.children.forEach((row, index) => {
        assert.strictEqual(
            row.descendants().filter((node) => node.tagName === "INPUT").length,
            0,
            "第 " + index + " 张卡片折叠时不该有输入框"
        );
        assert.ok(editChoiceButton(row), "第 " + index + " 张卡片要有「编辑」按钮");
        assert.strictEqual(
            editChoiceButton(row).getAttribute("aria-expanded"),
            "false",
            "折叠状态的 aria-expanded 要如实反映"
        );
    });

    const kfcRow = display.children[0];
    assert.ok(kfcRow.text().includes("肯德基"));
    // 别名、地点和标签本身一直看得见，藏起来的只是输入框。
    const chips = previewChips(kfcRow);
    assert.deepStrictEqual(
        chips.map((chip) => chip.text()).sort(),
        ["KFC", "快餐", "梅园"],
        "折叠态要预览已有的别名、地点和标签，实际："
            + JSON.stringify(chips.map((c) => c.text()))
    );
    const locationPreview = previewRow(kfcRow, "locations");
    assert.ok(locationPreview, "有地点的店铺要渲染地点预览行");
    assert.ok(
        locationPreview.text().includes("地点") && locationPreview.text().includes("梅园"),
        "地点预览行要带类别前缀和地点：" + locationPreview.text()
    );
    chips.forEach((chip) => {
        assert.strictEqual(
            chip.children.some((node) => node.tagName === "BUTTON"),
            false,
            "折叠态的预览块不该带删除按钮，浏览时误点会直接删数据"
        );
    });

    // 没有别名、地点和标签的店铺不该渲染空的预览行。
    const plainRow = display.children[2];
    assert.ok(plainRow.text().includes("米饭"));
    assert.strictEqual(previewChips(plainRow).length, 0);

    assert.strictEqual(
        harness.element("choice-filter-note").textContent,
        "共 4 家店铺。"
    );
}

// 点「编辑」展开出三个输入框，点「收起」再折回去；展开时别名输入框直接拿到焦点。
async function checkEditorTogglesOpenAndClosed() {
    const harness = createHarness();
    await harness.settle();

    const row = openEditor(harness, 0);
    assert.ok(row.classList.contains("choice-expanded"), "展开后卡片要有展开态类名");
    assert.strictEqual(
        editChoiceButton(row).getAttribute("aria-expanded"),
        "true",
        "展开后 aria-expanded 要是 true"
    );
    assert.deepStrictEqual(
        metaInputs(row).map((input) => input.dataset.metaKind).sort(),
        ["aliases", "locations", "tags"],
        "展开后要同时有别名、地点和标签三个输入框"
    );
    assert.strictEqual(
        metaInput(row, "aliases").focused,
        true,
        "展开就是为了改东西，别名输入框应该直接拿到焦点"
    );
    // 预览不因为展开而消失：编辑时也要看得见当前有哪些别名、地点和标签。
    assert.strictEqual(
        previewChips(row).length,
        3,
        "展开后预览里的别名、地点和标签块都要保留"
    );

    // 两张卡片可以同时展开（NN/g：允许一次打开多个，不要互相踢掉）。
    const other = openEditor(harness, 1);
    assert.ok(other.classList.contains("choice-expanded"));
    assert.ok(
        harness.element("display-food-choice").children[0].classList.contains("choice-expanded"),
        "展开第二张卡片不该把第一张收起来"
    );

    editChoiceButton(harness.element("display-food-choice").children[0]).click();
    const collapsed = harness.element("display-food-choice").children[0];
    assert.ok(!collapsed.classList.contains("choice-expanded"), "再点一次应该收起");
    assert.strictEqual(metaInputs(collapsed).length, 0);
    assert.ok(
        harness.element("display-food-choice").children[1].classList.contains("choice-expanded"),
        "收起一张不该影响另一张"
    );
}

// 列表内筛选：复用首页那套匹配，所以别名（KFC）和标签（快餐）都能当筛选词。
async function checkChoiceFilter() {
    const harness = createHarness();
    await harness.settle();
    const filter = harness.element("choice-filter-input");
    const note = harness.element("choice-filter-note");
    const display = harness.element("display-food-choice");

    filter.value = "KFC";
    filter.dispatch("input");
    assert.strictEqual(display.children.length, 1, "按别名筛选应该只剩肯德基");
    assert.ok(display.children[0].text().includes("肯德基"));
    assert.strictEqual(note.textContent, "筛选出 1 / 4 家店铺。");

    filter.value = "快餐";
    filter.dispatch("input");
    assert.strictEqual(display.children.length, 2, "标签命中两家：肯德基和麦当劳");
    assert.strictEqual(note.textContent, "筛选出 2 / 4 家店铺。");

    // 多关键词 AND 落空会回退到 OR，这时匹配结果按得分排序
    // （重庆小面精确命中标签拿 3100 分，排在两家「快餐」前面）。
    // 管理列表不能跟着重排：必须保持店铺目前的顺序。
    filter.value = "面 快餐";
    filter.dispatch("input");
    assert.strictEqual(display.children.length, 3);
    assert.deepStrictEqual(
        display.children.map((row) => row.text().includes("重庆小面") ? "重庆小面" : "两家快餐"),
        ["两家快餐", "两家快餐", "重庆小面"],
        "筛选结果要保持店铺目前的顺序，不能按匹配分重排"
    );
    assert.ok(display.children[0].text().includes("肯德基"), "第一个该是肯德基");
    assert.ok(display.children[1].text().includes("麦当劳"), "第二个该是麦当劳");
    assert.strictEqual(
        note.textContent,
        "筛选出 3 / 4 家店铺。没有店铺同时包含全部关键词，下面是部分匹配。",
        "回退到 OR 时要说明这是部分匹配"
    );

    filter.value = "不存在的食物";
    filter.dispatch("input");
    assert.strictEqual(display.children.length, 0);
    assert.ok(note.textContent.includes("没有匹配"), "筛不到要有空状态：" + note.textContent);

    filter.value = "";
    filter.dispatch("input");
    assert.strictEqual(display.children.length, CHOICES.length);
    assert.strictEqual(note.textContent, "共 4 家店铺。");
}

// 地点是独立字段：首页搜索和列表筛选都按 locations 命中，结果说明标明「地点」。
async function checkLocationSearchAndFilter() {
    const harness = createHarness();
    await harness.settle();

    const searchInput = harness.element("food-search-input");
    const results = harness.element("food-search-results");
    searchInput.value = "梅园";
    searchInput.dispatch("input");
    assert.strictEqual(results.children.length, 1, "按地点搜索应只命中肯德基：" + results.text());
    assert.ok(results.text().includes("肯德基"));
    assert.ok(
        results.text().includes("地点 梅园"),
        "搜索结果要标明命中的是地点：" + results.text()
    );

    const filter = harness.element("choice-filter-input");
    const display = harness.element("display-food-choice");
    filter.value = "梅园";
    filter.dispatch("input");
    assert.strictEqual(display.children.length, 1, "按地点筛选应只显示肯德基");
    assert.ok(display.children[0].text().includes("肯德基"));
    assert.strictEqual(
        harness.element("choice-filter-note").textContent,
        "筛选出 1 / 4 家店铺。"
    );

    filter.value = "";
    filter.dispatch("input");
    assert.strictEqual(display.children.length, CHOICES.length);
}

// 地点和标签分开编辑：加地点只写 locations，删地点只删 locations，不能动 tags。
async function checkLocationMetaEditsSeparatelyFromTags() {
    const harness = createHarness();
    await harness.settle();
    const row = openEditor(harness, 0);

    assert.strictEqual(metaRow(row, "locations").children[0].textContent, "地点");
    assert.strictEqual(metaRow(row, "tags").children[0].textContent, "标签");
    assert.ok(metaRow(row, "locations").text().includes("梅园"));
    assert.ok(!metaRow(row, "locations").text().includes("快餐"));
    assert.ok(metaRow(row, "tags").text().includes("快餐"));
    assert.ok(!metaRow(row, "tags").text().includes("梅园"));

    const locationInput = metaInput(row, "locations");
    locationInput.value = "桂园";
    metaAddButton(locationInput).click();
    await harness.settle(5);

    let refreshed = harness.element("display-food-choice").children[0];
    let locationRow = metaRow(refreshed, "locations");
    let tagRow = metaRow(refreshed, "tags");
    assert.ok(locationRow.text().includes("桂园"), "新地点没有渲染在「地点」行：" + locationRow.text());
    assert.ok(!tagRow.text().includes("桂园"), "新地点不该被当成标签：" + tagRow.text());
    assert.ok(locationRow.text().includes("梅园"), "加地点不能丢掉已有地点");
    assert.ok(tagRow.text().includes("快餐"), "加地点不能影响已有标签");

    const newLocationChip = metaChip(refreshed, "桂园");
    assert.ok(newLocationChip && newLocationChip.parentElement === locationRow);
    metaChipRemoveButton(newLocationChip).click();
    await harness.settle(5);

    refreshed = harness.element("display-food-choice").children[0];
    locationRow = metaRow(refreshed, "locations");
    tagRow = metaRow(refreshed, "tags");
    assert.ok(!locationRow.text().includes("桂园"), "删除后的地点不该还在");
    assert.ok(locationRow.text().includes("梅园"));
    assert.ok(tagRow.text().includes("快餐"), "删地点不能动标签");
    assert.strictEqual(metaChip(refreshed, "快餐").parentElement, tagRow);

    // 再删一个已有地点，验证删除接口只作用于 locations。
    metaChipRemoveButton(metaChip(refreshed, "梅园")).click();
    await harness.settle(5);
    refreshed = harness.element("display-food-choice").children[0];
    locationRow = metaRow(refreshed, "locations");
    tagRow = metaRow(refreshed, "tags");
    assert.ok(!locationRow.text().includes("梅园"));
    assert.ok(tagRow.text().includes("快餐"));
}

// 加别名会让整张列表重渲染，筛选词和已经展开的编辑器都必须活下来。
async function checkFilterAndEditorSurviveRerender() {
    const harness = createHarness();
    await harness.settle();
    const filter = harness.element("choice-filter-input");
    filter.value = "快餐";
    filter.dispatch("input");

    const row = openEditor(harness, 0);
    const input = metaInput(row, "aliases");
    input.value = "KFC-两家都有";
    metaAddButton(input).click();
    await harness.settle(5);

    const display = harness.element("display-food-choice");
    assert.strictEqual(filter.value, "快餐", "筛选框里的词不该被清掉");
    assert.strictEqual(display.children.length, 2, "刷新后筛选结果应该还在");
    const refreshed = display.children[0];
    assert.ok(
        metaInput(refreshed, "aliases"),
        "刷新后展开的编辑器不该自己收起来"
    );
    assert.ok(refreshed.text().includes("KFC-两家都有"), "新别名没渲染出来");
}

// 新店铺排在列表最后：加完自动展开它的编辑器，不然长列表里根本找不到。
async function checkNewChoiceOpensItsEditor() {
    const harness = createHarness();
    await harness.settle();
    harness.element("user-food-choice").value = "老乡鸡";
    harness.element("add-food-choice-btn").click();
    await harness.settle(5);

    const display = harness.element("display-food-choice");
    assert.strictEqual(display.children.length, CHOICES.length + 1);
    const last = display.children[display.children.length - 1];
    assert.ok(last.text().includes("老乡鸡"), "新店铺要出现在列表里");
    assert.ok(last.classList.contains("choice-expanded"), "新店铺的编辑器应该自动展开");
    assert.deepStrictEqual(
        metaInputs(last).map((input) => input.dataset.metaKind).sort(),
        ["aliases", "locations", "tags"]
    );
    assert.strictEqual(harness.element("user-food-choice").value, "", "添加框要清空");
    assert.strictEqual(
        last.scrolledIntoView,
        true,
        "新店铺在列表最后，要滚到可见处，否则用户看不到加成功了"
    );
    assert.strictEqual(
        metaInput(last, "aliases").focused,
        false,
        "自动展开不能抢焦点：用户可能还要接着加下一个店铺"
    );
}

// 筛选词正好不匹配新店铺时，加完它会"消失"——这时要把筛选清掉让用户看得见。
async function checkNewChoiceClearsNonMatchingFilter() {
    const harness = createHarness();
    await harness.settle();
    const filter = harness.element("choice-filter-input");
    filter.value = "快餐";
    filter.dispatch("input");
    assert.strictEqual(harness.element("display-food-choice").children.length, 2);

    harness.element("user-food-choice").value = "老乡鸡";
    harness.element("add-food-choice-btn").click();
    await harness.settle(5);

    assert.strictEqual(filter.value, "", "新店铺不匹配筛选词时应该把筛选清掉");
    const display = harness.element("display-food-choice");
    assert.strictEqual(display.children.length, CHOICES.length + 1);
    assert.ok(display.text().includes("老乡鸡"), "加完必须看得见");
}

// 可选项页静态结构：筛选框在列表上方，状态说明在筛选框和列表之间。
function checkChoicesMarkup() {
    const html = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");
    const filter = html.indexOf('id="choice-filter-input"');
    const note = html.indexOf('id="choice-filter-note"');
    const list = html.indexOf('id="display-food-choice"');
    assert.ok(filter !== -1, "筛选输入框（#choice-filter-input）不见了");
    assert.ok(note !== -1, "筛选状态说明（#choice-filter-note）不见了");
    assert.ok(list !== -1, "店铺列表（#display-food-choice）不见了");
    assert.ok(filter < list, "筛选框必须在店铺列表上方");
    assert.ok(filter < note && note < list, "状态说明要夹在筛选框和列表之间");
    assert.ok(
        html.includes('for="choice-filter-input"'),
        "筛选输入框要有配对的 label"
    );
}

// 草稿：展开的输入框里"打了字还没提交"的内容，不能因为别的原因重渲染而消失。
// 筛选框每敲一个字都会重建整张列表，这条曾经是坏的（用户打了一半的字被抹掉）。
async function checkDraftsSurviveRerender() {
    const harness = createHarness();
    await harness.settle();

    const row = openEditor(harness, 0);
    const aliasInput = metaInput(row, "aliases");
    aliasInput.value = "还没提交的草稿";
    aliasInput.dispatch("input");

    // 筛选词仍然匹配这一项，卡片会留在列表里（只是被重建）
    const filter = harness.element("choice-filter-input");
    filter.value = "肯德基";
    filter.dispatch("input");

    const afterFilter = harness.element("display-food-choice").children[0];
    assert.ok(afterFilter.classList.contains("choice-expanded"), "筛选后卡片应该还开着");
    assert.strictEqual(
        metaInput(afterFilter, "aliases").value,
        "还没提交的草稿",
        "在筛选框里打字不该抹掉别的卡片里打了一半的内容"
    );

    // 在另一张卡片上真的加一个别名：整表重渲染
    filter.value = "";
    filter.dispatch("input");
    const second = openEditor(harness, 1);
    const otherInput = metaInput(second, "aliases");
    otherInput.value = "另一张卡的草稿";
    otherInput.dispatch("input");
    const tagInput = metaInput(openEditor(harness, 2), "tags");
    tagInput.value = "触发重渲染";
    metaAddButton(tagInput).click();
    await harness.settle(5);

    const list = harness.element("display-food-choice");
    assert.ok(
        metaInput(list.children[1], "aliases"),
        "加完标签后第 2 张卡应该还开着"
    );
    assert.strictEqual(
        metaInput(list.children[1], "aliases").value,
        "另一张卡的草稿",
        "别处加别名导致重渲染时，草稿也要留着"
    );

    // 提交成功后草稿要清掉，否则下次展开会看到上一次的残留
    const kfc = list.children[0];
    const submitInput = metaInput(kfc, "aliases");
    submitInput.value = "已提交的别名";
    submitInput.dispatch("input");
    metaAddButton(submitInput).click();
    await harness.settle(5);
    assert.strictEqual(
        metaInput(harness.element("display-food-choice").children[0], "aliases").value,
        "",
        "提交成功后草稿要清掉"
    );

    // 提交失败时草稿要留着，用户改一下就能重试
    const failHarness = createHarness();
    await failHarness.settle();
    const failRow = openEditor(failHarness, 0);
    const failInput = metaInput(failRow, "aliases");
    failInput.value = "提交会失败的别名";
    failInput.dispatch("input");
    failHarness.options.failAliasMutation = true;
    metaAddButton(failInput).click();
    await failHarness.settle(5);
    assert.strictEqual(
        metaInput(failHarness.element("display-food-choice").children[0], "aliases").value,
        "提交会失败的别名",
        "提交失败时不能连用户输入一起丢掉"
    );

    // 光看上面那条还不够：失败时列表根本没重渲染，输入框本来就还在。
    // 真正的考验是"之后因为别的原因重渲染"——这时草稿必须还在。
    failHarness.options.failAliasMutation = false;
    const failFilter = failHarness.element("choice-filter-input");
    failFilter.value = "肯德基";
    failFilter.dispatch("input");
    assert.strictEqual(
        metaInput(failHarness.element("display-food-choice").children[0], "aliases").value,
        "提交会失败的别名",
        "提交失败后再触发重渲染，没提交的内容也不能丢"
    );
}

// 展开态和草稿都是对当前列表的镜像，整表被换掉之后不能还留着旧 id 的状态。
async function checkChoiceStateDoesNotOutliveTheList() {
    const harness = createHarness();
    await harness.settle();
    const row = openEditor(harness, 0);
    const input = metaInput(row, "aliases");
    input.value = "旧列表的草稿";
    input.dispatch("input");

    // 模拟重新加载：同一批 id 被换成了完全不同的店铺
    harness.sandbox.AppApi.initialize = async () => ({
        choices: [{ id: 9, name: "完全不同的新菜", aliases: [], locations: [], tags: [] }],
        history: []
    });
    harness.element("retry-load-btn").dispatch("click");
    await harness.settle(6);

    const list = harness.element("display-food-choice");
    assert.strictEqual(list.children.length, 1);
    assert.ok(list.children[0].text().includes("完全不同的新菜"));
    assert.ok(
        !list.children[0].classList.contains("choice-expanded"),
        "用户从没打开过的新店铺不该自己展开"
    );
    assert.strictEqual(
        metaInputs(list.children[0]).length,
        0,
        "旧列表的展开态不该带到新列表上"
    );

    // 展开态和草稿的剪枝：让同一个店铺（id 和名字都没变）先离开列表，
    // 再原样装回来。不剪枝的话，它会带着上次的展开状态和草稿回来。
    harness.sandbox.AppApi.initialize = async () => ({
        choices: [CHOICES[1]],
        history: []
    });
    harness.element("retry-load-btn").dispatch("click");
    await harness.settle(6);
    assert.strictEqual(harness.element("display-food-choice").children.length, 1);

    harness.sandbox.AppApi.initialize = async () => ({ choices: CHOICES, history: [] });
    harness.element("retry-load-btn").dispatch("click");
    await harness.settle(6);

    const back = harness.element("display-food-choice").children[0];
    assert.ok(back.text().includes("肯德基"), "店铺应该被装回来");
    assert.strictEqual(
        metaInputs(back).length,
        0,
        "店铺离开过列表，它的展开态就该被剪掉"
    );
    // 再展开时不能看到上一份数据的草稿
    const reopened = openEditor(harness, 0);
    assert.strictEqual(
        metaInput(reopened, "aliases").value,
        "",
        "店铺离开过列表，它的草稿就该被剪掉"
    );
}

// 写成功但列表刷新失败时，focusMeta 不能留着——否则下一次因为别的原因
// 重渲染（比如在筛选框里打字）会突然把光标塞进那个输入框。
async function checkStaleFocusRequestIsDropped() {
    const harness = createHarness();
    await harness.settle();
    const row = openEditor(harness, 0);
    const aliasInput = metaInput(row, "aliases");
    aliasInput.value = "西式";
    aliasInput.dispatch("input");
    harness.options.failRefresh = true;
    metaAddButton(aliasInput).click();
    await harness.settle(5);

    const filter = harness.element("choice-filter-input");
    filter.focus();
    filter.value = "肯";
    filter.dispatch("input");

    // 焦点必须还在筛选框里：泄漏的 focusMeta 会在这次重渲染时
    // 把光标塞进新渲染出来的别名输入框。
    assert.strictEqual(
        harness.sandbox.document.activeElement,
        filter,
        "在筛选框里打字，焦点不该被列表抢走"
    );
}

// 折叠时 aria-controls 指向的容器还不存在，这时不能写这个属性（无效引用）。
async function checkAriaControlsOnlyWhenExpanded() {
    const harness = createHarness();
    await harness.settle();
    const collapsed = harness.element("display-food-choice").children[0];
    const collapsedButton = editChoiceButton(collapsed);
    assert.strictEqual(
        collapsedButton.getAttribute("aria-controls"),
        undefined,
        "折叠态没有 .choice-meta 元素，不该写 aria-controls"
    );

    const expanded = openEditor(harness, 0);
    const expandedButton = editChoiceButton(expanded);
    const target = expandedButton.getAttribute("aria-controls");
    assert.strictEqual(target, "choice-meta-" + CHOICES[0].id);
    assert.ok(
        expanded.descendants().some((node) => node.id === target),
        "展开后 aria-controls 必须指向真实存在的元素"
    );

    // 再收起时属性要撤掉，不能留着指向已经不存在的元素
    expandedButton.click();
    assert.strictEqual(
        editChoiceButton(harness.element("display-food-choice").children[0])
            .getAttribute("aria-controls"),
        undefined,
        "收起后要撤掉 aria-controls"
    );
}

// 收起编辑器时，如果焦点正在被删掉的输入框里，要把焦点交回「编辑」按钮，
// 否则浏览器会把焦点丢回 <body>，键盘用户就迷路了。
async function checkCollapseKeepsFocusInTheCard() {
    const harness = createHarness();
    await harness.settle();
    const row = openEditor(harness, 0);
    metaInput(row, "aliases").focus();

    const openRow = harness.element("display-food-choice").children[0];
    assert.strictEqual(
        harness.sandbox.document.activeElement,
        metaInput(openRow, "aliases"),
        "桩里 focus() 要真的更新 activeElement"
    );

    editChoiceButton(openRow).click();
    const closed = harness.element("display-food-choice").children[0];
    assert.strictEqual(metaInputs(closed).length, 0, "收起后输入框要移除");
    assert.strictEqual(
        editChoiceButton(closed).focused,
        true,
        "收起时焦点要交回「编辑」按钮，不能掉到 body 上"
    );
}

// 加载失败时列表被换成「无法连接本地服务」，上面那句"共 N 家店铺"必须一起清掉。
async function checkFilterNoteIsClearedOnLoadFailure() {
    const harness = createHarness();
    await harness.settle();
    assert.ok(harness.element("choice-filter-note").textContent.includes("共 4 家店铺"));

    harness.sandbox.AppApi.initialize = async () => {
        throw new Error("连不上");
    };
    harness.element("retry-load-btn").dispatch("click");
    await harness.settle(6);

    assert.ok(
        harness.element("display-food-choice").children[0].textContent
            .includes("无法连接本地服务"),
        "加载失败要显示不可用状态"
    );
    assert.strictEqual(
        harness.element("choice-filter-note").textContent,
        "",
        "列表已经换成失败状态，候选人数量的说明不能还留着"
    );
}

// 和筛选无关的重渲染不该反复重写 aria-live 区域，否则屏幕阅读器会重复播报。
async function checkFilterNoteIsNotRewrittenUnnecessarily() {
    const harness = createHarness();
    await harness.settle();
    const note = harness.element("choice-filter-note");
    let writes = 0;
    let value = note.textContent;
    Object.defineProperty(note, "textContent", {
        get() { return value; },
        set(next) { writes += 1; value = next; },
        configurable: true
    });

    const row = openEditor(harness, 0);
    const input = metaInput(row, "aliases");
    input.value = "不改变数量的别名";
    metaAddButton(input).click();
    await harness.settle(5);

    assert.strictEqual(writes, 0, "内容没变就不该重写 live region，实际写了 " + writes + " 次");

    // 内容真的变了还是要写
    const filter = harness.element("choice-filter-input");
    filter.value = "肯德基";
    filter.dispatch("input");
    assert.strictEqual(writes, 1, "筛选结果变化时要更新说明");
    assert.ok(value.includes("筛选出 1 / 4"));
}

// 页头：头图由 CSS 提供，页面里不再叠装饰文字（图上本来就写着「吃什么」），
// 但屏幕阅读器可见的 h1 必须留着。
function checkHeaderMarkup() {
    const html = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");
    const css = fs.readFileSync(path.join(__dirname, "..", "main.css"), "utf8");
    const header = html
        .slice(html.indexOf("<header>"), html.indexOf("</header>"))
        // 注释里提到 <span> 不算标记，先剥掉注释再判断。
        .replace(/<!--[\s\S]*?-->/g, "");
    assert.ok(header.includes('class="visually-hidden"'), "页头必须保留屏幕阅读器可见的 h1");
    assert.ok(header.includes("今天吃什么"), "h1 文案被改动了");
    assert.ok(
        !/<span/.test(header),
        "页头不该再叠装饰文字：头图里已经写着「吃什么」"
    );

    const url = css.match(/background:\s*url\(([^)]+)\)/);
    assert.ok(url, "header 没有引用头图");
    const image = url[1].trim();
    assert.ok(
        image.startsWith("images/"),
        "头图路径应该相对于 main.css 放在 images/ 下，实际：" + image
    );
    // 静态服务只允许 images/ 与 fonts/ 两个目录，引用别的目录会 404。
    const file = path.join(__dirname, "..", image);
    assert.ok(fs.existsSync(file), "头图文件不存在：" + image);
    const size = fs.statSync(file).size;
    assert.ok(
        size < 600 * 1024,
        "头图是首屏资源，不该超过 600KB（当前 " + Math.round(size / 1024) + "KB）：" + image
    );
    assert.ok(!css.includes("header > span"), "header > span 的样式已经没用了，不该留着");
}

// 首页静态结构：欢迎语和装饰引号都已经删掉，选择框直接跟在视图开头。
function checkHomeMarkup() {
    const html = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");
    const css = fs.readFileSync(path.join(__dirname, "..", "main.css"), "utf8");
    assert.ok(
        html.includes('class="home-choice-layout"'),
        "选择框容器（.home-choice-layout）不见了"
    );
    assert.ok(!html.includes('class="welcome-line"'), "欢迎语已经删掉，不该再加回来");
    assert.ok(
        !html.includes("想好要点什么了吗"),
        "欢迎语文案已经删掉，不该再加回来"
    );
    assert.ok(!html.includes('class="quote"'), "装饰引号应该已经删掉");
    assert.ok(!css.includes(".welcome-line"), "欢迎语的样式已经没用了，不该留着");
    // 欢迎语原来是 home-view 的第一行，删掉后选择框应该紧跟在 section 之后。
    const view = html.slice(html.indexOf('id="home-view"'), html.indexOf('class="home-choice-layout"'));
    assert.ok(
        !/<p\b/.test(view),
        "home-view 里在选择框之前不该再有段落：删掉欢迎语之后这里应该是空的"
    );
}

function checkPhase3BMarkup() {
    const html = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");
    const css = fs.readFileSync(path.join(__dirname, "..", "main.css"), "utf8");
    assert.ok(html.includes('data-value="archived">已归档</button>'), "店铺筛选缺少已归档 tab");
    for (const [val, label] of [["all", "全部"], ["good", "好吃"], ["neutral", "一般"], ["bad", "不好吃"], ["unrated", "未评价"], ["archived", "已归档"]]) {
        assert.ok(html.includes(`data-value="${val}">${label}</button>`), "菜品筛选缺少 " + label);
    }
    assert.ok(html.includes('id="archive-dish"'), "dish-dialog 缺少归档按钮");
    assert.ok(html.includes('id="shop-meta-dialog"'), "缺少 shop-meta-dialog");
    assert.ok(html.includes('id="merge-dialog"'), "缺少 merge-dialog");
    assert.ok(html.includes('id="split-dialog"'), "缺少 split-dialog");
    assert.ok(html.includes('id="shop-meta-section"'), "详情页缺少店铺属性区");
    assert.ok(html.includes('id="shop-children-section"'), "详情页缺少下属档口区");
    assert.ok(css.includes(".neutral") && css.includes(".unrated"), "CSS 缺少四档评价样式");
    assert.ok(css.includes(".badge-archived"), "CSS 缺少归档徽标样式");
}

async function checkArchiveAndFilterBehavior() {
    const archivedShop = {
        id: 20, name: "老字号面馆", kind: "shop", parentId: null, brand: null, archived: true,
        aliases: [], locations: [{ id: 21, location: "广八路" }], tags: [],
        dishes: [{ id: 201, name: "热干面", rating: "good", comment: "", archived: false }]
    };
    const canteen = {
        id: 30, name: "桂园食堂", kind: "canteen", parentId: null, brand: null, archived: false,
        aliases: [], locations: [{ id: 31, location: "桂园" }], tags: [], dishes: []
    };
    const stall = {
        id: 31, name: "桂园一楼面档", kind: "stall", parentId: 30, brand: "测试品牌", archived: false,
        aliases: [], locations: [{ id: 32, location: "桂园" }], tags: [],
        dishes: [
            { id: 301, name: "酸辣粉", rating: "neutral", comment: "还行", archived: false },
            { id: 302, name: "拌粉", rating: "unrated", comment: "", archived: false },
            { id: 303, name: "停售汤粉", rating: "good", comment: "停卖了", archived: true }
        ]
    };
    const harness = createHarness({
        state: {
            choices: [canteen, stall, archivedShop],
            history: [{
                id: "hv1", shopId: 20, spotNameSnapshot: "老字号面馆", items: [], note: "",
                food: "老字号面馆", selectedAt: RECENT_WITH_MILLIS.toISOString(), editable: true, deletable: true
            }]
        }
    });
    harness.sandbox.renderShopRow = harness.sandbox.renderShopRow; // keep real row renderer
    await harness.settle();

    // 活跃列表不包含已归档门店，说明里有另 1 家已归档提示。
    const list = harness.element("display-food-choice");
    assert.strictEqual(list.children.length, 2, "默认列表不应显示已归档店铺");
    assert.ok(harness.element("choice-filter-note").textContent.includes("另 1 家已归档"));
    assert.ok(harness.element("recommendations").textContent.includes("从 2 家店里挑一家"));

    // 首页搜索排除已归档店铺，但给出提示。
    harness.element("food-search-input").value = "老字号";
    harness.element("food-search-input").dispatch("input");
    assert.ok(harness.element("food-search-results").text().includes("1 家已归档店铺匹配"));

    // 随机选店不会抽到已归档店铺。
    for (let i = 0; i < 10; i++) {
        harness.sandbox.generateRandomFood();
        assert.notStrictEqual(harness.sandbox.state.pendingShopId, 20, "随机选店不应抽中已归档店铺");
    }

    // 切换到已归档 tab 后可看到老字号面馆。
    harness.element("shop-filters").children.find(b => b.dataset.value === "archived").click();
    assert.strictEqual(harness.element("display-food-choice").children.length, 1);
    assert.ok(harness.element("display-food-choice").text().includes("老字号面馆"));

    // 排行榜标注已归档。
    assert.ok(harness.element("food-ranking").text().includes("老字号面馆（已归档）"));

    // 四档评价 + 菜品归档筛选。
    harness.sandbox.window.location.hash = "#shops/31";
    harness.sandbox.renderRoute();
    const dishTabs = harness.element("dish-filters").children;
    assert.ok(dishTabs.find(b => b.dataset.value === "all").textContent === "全部 2");
    assert.ok(dishTabs.find(b => b.dataset.value === "neutral").textContent === "一般 1");
    assert.ok(dishTabs.find(b => b.dataset.value === "unrated").textContent === "未评价 1");
    assert.ok(dishTabs.find(b => b.dataset.value === "archived").textContent === "已归档 1");
    dishTabs.find(b => b.dataset.value === "neutral").click();
    assert.strictEqual(harness.element("dishes").children.length, 1);
    assert.ok(harness.element("dishes").text().includes("酸辣粉"));
    dishTabs.find(b => b.dataset.value === "archived").click();
    assert.strictEqual(harness.element("dishes").children.length, 1);
    assert.ok(harness.element("dishes").text().includes("停售汤粉"));

    // 属性弹窗的父级下拉排除自身和子孙，避免循环引用。
    harness.sandbox.openShopMetaDialog(canteen);
    const parentValues = harness.element("shop-meta-parent").children.map(o => o.value);
    assert.ok(!parentValues.includes("30"), "父级下拉不能包含自身");
    assert.ok(!parentValues.includes("31"), "父级下拉不能包含下属档口");

    // 全部归档时随机选店给出明确提示。
    const allArchived = createHarness({ state: { choices: [archivedShop], history: [] } });
    await allArchived.settle();
    allArchived.sandbox.generateRandomFood();
    assert.ok(allArchived.element("form-error").textContent.includes("没有未归档的店铺"));
}

async function checkMergeAndSplitPreviews() {
    const canteen = {
        id: 1, name: "梅园食堂", kind: "canteen", parentId: null, brand: null, archived: false,
        aliases: [{ id: 1, alias: "梅食" }],
        locations: [{ id: 1, location: "梅园" }],
        tags: [{ id: 1, tag: "食堂" }],
        dishes: [
            { id: 101, name: "黄焖鸡", rating: "good", comment: "好吃", archived: false },
            { id: 102, name: "麻辣烫", rating: "neutral", comment: "", archived: false }
        ]
    };
    const branch = {
        id: 2, name: "梅园黄焖鸡", kind: "stall", parentId: 1, brand: null, archived: false,
        aliases: [], locations: [{ id: 2, location: "梅园" }], tags: [],
        dishes: [
            { id: 201, name: "黄焖鸡", rating: "bad", comment: "略咸", archived: false }
        ]
    };
    const harness = createHarness({
        state: {
            choices: [canteen, branch],
            history: [
                {
                    id: "m1", shopId: 1, spotNameSnapshot: "梅园食堂",
                    items: [{ dishId: 101, name: "黄焖鸡" }], note: "",
                    food: "黄焖鸡", selectedAt: RECENT_WITH_MILLIS.toISOString(), editable: true, deletable: true
                },
                {
                    id: "m2", shopId: 1, spotNameSnapshot: "梅园食堂",
                    items: [{ dishId: 101, name: "黄焖鸡" }, { dishId: 102, name: "麻辣烫" }], note: "",
                    food: "黄焖鸡", selectedAt: RECENT_WITH_MILLIS.toISOString(), editable: true, deletable: true
                }
            ]
        }
    });
    await harness.settle();

    // 合并预览：检测菜品冲突、目标在源子树上提、历史快照同步。
    harness.sandbox.openMergeDialog(canteen);
    assert.strictEqual(harness.element("merge-dialog").open, true);
    const mergePreviewText = harness.element("merge-preview").text();
    assert.ok(mergePreviewText.includes("迁入 1 道，同名合并 1 道"), mergePreviewText);
    assert.ok(mergePreviewText.includes("菜品冲突 1 道"), mergePreviewText);
    assert.ok(mergePreviewText.includes("黄焖鸡（源：好吃 / 目标：不好吃）"), mergePreviewText);
    assert.ok(mergePreviewText.includes("自动上提其父级"), mergePreviewText);
    assert.strictEqual(harness.element("merge-sync-history").checked, true);
    assert.ok(harness.element("merge-sync-text").textContent.includes("2 条"));
    harness.sandbox.cancelMerge();
    assert.strictEqual(harness.element("merge-dialog").open, false);

    // 拆分预览：检测 dishId 断开风险提示（双向）以及食堂默认拆成档口。
    harness.sandbox.openSplitDialog(canteen);
    assert.strictEqual(harness.element("split-dialog").open, true);
    assert.strictEqual(harness.element("split-kind").value, "stall");
    assert.strictEqual(harness.element("split-parent").value, "1");
    // 勾选菜品 101（黄焖鸡）并勾选历史 m1（含 101），留下历史 m2（含 101 和 102）-> stayed_dish_moved！
    const dishCheckboxes = harness.element("split-dishes").descendants().filter(n => n.type === "checkbox");
    const historyCheckboxes = harness.element("split-history").descendants().filter(n => n.type === "checkbox");
    dishCheckboxes[0].checked = true;
    dishCheckboxes[0].dispatch("change");
    historyCheckboxes[0].checked = true;
    historyCheckboxes[0].dispatch("change");
    let splitText = harness.element("split-preview").text();
    assert.ok(splitText.includes("留在源店的历史中有 1 处引用了迁出菜品"), splitText);
    assert.strictEqual(harness.element("split-sync-history").checked, true);
    assert.ok(harness.element("split-sync-text").textContent.includes("1 条"));

    // 取消勾选菜品 101 -> moved_dish_stayed！
    dishCheckboxes[0].checked = false;
    dishCheckboxes[0].dispatch("change");
    splitText = harness.element("split-preview").text();
    assert.ok(splitText.includes("所选历史中有 1 处菜品引用仍留在源店"), splitText);
    harness.sandbox.cancelSplit();
    assert.strictEqual(harness.element("split-dialog").open, false);
}

function checkPhase3CMarkup() {
    const html = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");
    const css = fs.readFileSync(path.join(__dirname, "..", "main.css"), "utf8");
    for (const id of [
        "random-filters", "random-location", "random-kind", "random-tag", "random-dedupe-brand",
        "shop-facet-filters", "filter-kind", "filter-location", "filter-brand", "filter-tag",
        "group-by-brand", "clear-shop-facets", "brand-suggestions"
    ]) {
        assert.ok(html.includes(`id="${id}"`), "index.html 缺少 #" + id);
    }
    const filter = html.indexOf('id="choice-filter-input"');
    const facets = html.indexOf('id="shop-facet-filters"');
    const note = html.indexOf('id="choice-filter-note"');
    assert.ok(filter < facets && facets < note, "多维筛选条应位于搜索框与说明之间");
    assert.ok(css.includes(".facet-bar") && css.includes(".brand-group-branches"), "CSS 缺少筛选与品牌分组样式");
    assert.ok(css.includes(".random-choice-panel #recommendations") && css.includes("min-height: 3.1em"), "CSS 应预留 #recommendations 高度，避免连点换一家时按钮跳动");
}

async function checkPhase3CFacetsAndBrandDedupe() {
    const shops = [
        {
            id: 1, name: "麦当劳（枫园）", kind: "shop", parentId: null, brand: "麦当劳", archived: false,
            aliases: [], locations: [{ id: 1, location: "枫园" }], tags: [{ id: 1, tag: "汉堡" }],
            dishes: [{ id: 11, name: "麦辣鸡腿堡", rating: "good", comment: "", archived: false }]
        },
        {
            id: 2, name: "麦当劳（工学部）", kind: "shop", parentId: null, brand: "麦当劳", archived: false,
            aliases: [], locations: [{ id: 2, location: "工学部" }], tags: [{ id: 2, tag: "汉堡" }],
            dishes: [{ id: 21, name: "板烧鸡腿堡", rating: "neutral", comment: "", archived: false }]
        },
        {
            id: 3, name: "McDonalds 街道口", kind: "shop", parentId: null, brand: "mcdonalds", archived: false,
            aliases: [], locations: [{ id: 3, location: "街道口" }], tags: [{ id: 3, tag: "汉堡" }], dishes: []
        },
        {
            id: 4, name: "麦当劳测试店", kind: "shop", parentId: null, brand: "MCDONALDS", archived: false,
            aliases: [], locations: [{ id: 4, location: "梅园" }], tags: [{ id: 4, tag: "快餐" }], dishes: []
        },
        {
            id: 5, name: "桂园面档", kind: "stall", parentId: null, brand: null, archived: false,
            aliases: [], locations: [{ id: 5, location: "桂园" }], tags: [{ id: 5, tag: "面" }], dishes: []
        },
        {
            id: 6, name: "旧麦当劳", kind: "shop", parentId: null, brand: "麦当劳", archived: true,
            aliases: [], locations: [{ id: 6, location: "梅园" }], tags: [{ id: 6, tag: "汉堡" }], dishes: []
        }
    ];

    const harness = createHarness({ state: { choices: shops, history: [] } });
    await harness.settle();

    // 默认按品牌去重：5 家活跃店 -> 麦当劳(2) + mcdonalds(2) + 桂园面档(1) = 3 组。
    assert.ok(
        harness.element("recommendations").textContent.includes("按品牌去重 3 组"),
        harness.element("recommendations").textContent
    );

    // 确定性验证：dedupeBrand=true 时，两家同品牌和一家独立店各自等概率；且「换一家」跳过同品牌其他分店。
    const dedupeSample = [
        shops[0], shops[1], shops[4]
    ];
    let pickFirst = harness.sandbox.pickRandomChoice(dedupeSample, { dedupeBrand: true }, () => 0.1);
    assert.strictEqual(pickFirst.groupCount, 2);
    assert.strictEqual(pickFirst.brandPeerCount, 2);
    assert.strictEqual(pickFirst.choice.brand, "麦当劳");
    let pickSecond = harness.sandbox.pickRandomChoice(dedupeSample, { dedupeBrand: true }, () => 0.9);
    assert.strictEqual(pickSecond.choice.id, 5, "第二个随机分组应等概率抽到独立店");
    let switched = harness.sandbox.pickRandomChoice(dedupeSample, { dedupeBrand: true, excludeShopId: 1 }, () => 0.0);
    assert.strictEqual(switched.choice.id, 5, "多组情况下换一家应跳过同品牌分店");
    let singleBrandSwitch = harness.sandbox.pickRandomChoice([shops[0], shops[1]], { dedupeBrand: true, excludeShopId: 1 }, () => 0.0);
    assert.strictEqual(singleBrandSwitch.choice.id, 2, "仅剩单一品牌时换一家应切换同品牌分店");

    // 筛选先于品牌分组：按地点「梅园」筛选时，只剩 id=4，不混入已归档 id=6 或其他地点分店。
    let locPicked = harness.sandbox.pickRandomChoice(shops, { location: "梅园", dedupeBrand: true }, () => 0.0);
    assert.strictEqual(locPicked.eligibleCount, 1);
    assert.strictEqual(locPicked.choice.id, 4);

    // 品牌搜素命中并展示「品牌 」前缀。
    harness.element("food-search-input").value = "mcdonalds";
    harness.element("food-search-input").dispatch("input");
    assert.ok(harness.element("food-search-results").text().includes("品牌 mcdonalds"), harness.element("food-search-results").text());

    // 列表多维筛选 + 未设品牌筛选 + 清除按钮。
    const kindSel = harness.element("filter-kind");
    const locSel = harness.element("filter-location");
    const brandSel = harness.element("filter-brand");
    const clearBtn = harness.element("clear-shop-facets");
    assert.strictEqual(clearBtn.hidden, true);
    brandSel.value = "mcdonalds";
    brandSel.dispatch("change");
    assert.strictEqual(clearBtn.hidden, false);
    assert.strictEqual(harness.element("display-food-choice").children.length, 2, "大小写不同的同品牌应一起筛出");
    locSel.value = "梅园";
    locSel.dispatch("change");
    assert.strictEqual(harness.element("display-food-choice").children.length, 1);
    assert.ok(harness.element("display-food-choice").text().includes("麦当劳测试店"));

    clearBtn.click();
    assert.strictEqual(clearBtn.hidden, true);
    assert.strictEqual(harness.element("display-food-choice").children.length, 5);

    kindSel.value = "stall";
    kindSel.dispatch("change");
    assert.strictEqual(harness.element("display-food-choice").children.length, 1);
    assert.ok(harness.element("display-food-choice").text().includes("桂园面档"));
    clearBtn.click();

    brandSel.value = "__none__";
    brandSel.dispatch("change");
    assert.strictEqual(harness.element("display-food-choice").children.length, 1);
    assert.ok(harness.element("display-food-choice").text().includes("桂园面档"));
    clearBtn.click();

    // 按品牌合并分组：5 家活跃店 -> 麦当劳(2分店) + mcdonalds(2分店) + 桂园面档 = 3 项，默认折叠分店。
    const groupCb = harness.element("group-by-brand");
    groupCb.checked = true;
    groupCb.dispatch("change");
    assert.strictEqual(harness.element("display-food-choice").children.length, 3);
    assert.ok(harness.element("choice-filter-note").textContent.includes("按品牌合并为 3 项"));
    const firstGroup = harness.element("display-food-choice").children[0];
    assert.ok(firstGroup.text().includes("2 家分店"));
    assert.strictEqual(firstGroup.children.length, 1, "默认折叠分店");
    firstGroup.children[0].click();
    assert.strictEqual(harness.element("display-food-choice").children[0].children.length, 2, "点击后展开分店列表");

    // 品牌自动补全 datalist 包含规范化去重后的品牌。
    harness.sandbox.openShopMetaDialog(shops[4]);
    const suggestions = harness.element("brand-suggestions").children.map(o => o.value);
    assert.deepStrictEqual(suggestions.sort(), ["mcdonalds", "麦当劳"].sort());
    harness.sandbox.cancelShopMeta();

    // 首页筛选无匹配时给予明确错误提示。
    const randLoc = harness.element("random-location");
    const randKind = harness.element("random-kind");
    randLoc.value = "桂园";
    randLoc.dispatch("change");
    randKind.value = "convenience";
    randKind.dispatch("change");
    assert.ok(harness.element("recommendations").textContent.includes("当前筛选条件下没有可选店铺"));
    harness.sandbox.generateRandomFood();
    assert.ok(harness.element("form-error").textContent.includes("当前筛选条件下没有可选店铺"));
}

async function main() {
    checkHomeMarkup();
    checkHeaderMarkup();
    checkChoicesMarkup();
    checkBackupMarkup();
    checkPhase3BMarkup();
    checkPhase3CMarkup();
    await checkArchiveAndFilterBehavior();
    await checkMergeAndSplitPreviews();
    await checkPhase3CFacetsAndBrandDedupe();
    await checkImportButtonOpensPicker();
    await checkImportPreviewDescriptions();
    await checkChoicesAreCollapsedByDefault();
    await checkEditorTogglesOpenAndClosed();
    await checkChoiceFilter();
    await checkLocationSearchAndFilter();
    await checkLocationMetaEditsSeparatelyFromTags();
    await checkFilterAndEditorSurviveRerender();
    await checkDraftsSurviveRerender();
    await checkChoiceStateDoesNotOutliveTheList();
    await checkStaleFocusRequestIsDropped();
    await checkAriaControlsOnlyWhenExpanded();
    await checkCollapseKeepsFocusInTheCard();
    await checkFilterNoteIsClearedOnLoadFailure();
    await checkFilterNoteIsNotRewrittenUnnecessarily();
    await checkNewChoiceOpensItsEditor();
    await checkNewChoiceClearsNonMatchingFilter();
    await checkFocusIsRestored();
    await checkFailedRemovalReenablesTheButton();
    await checkRemovalWithFailedRefreshRemovesTheChip();
    await checkHistoryEditorEditsFoodAndTime();
    await checkHistoryEditorKeepsTimeWhenOnlyTheFoodChanges();
    await checkMealPickerListsRestaurantAndDishes();
    await checkHomeConfirmUsesMealPicker();
    await checkNoDishShopRecordsDirectly();
    await checkHistoryRowShowsDishAndShop();
    await checkHistoryEditPreservesShopId();
    await checkRecentListShowsRecordFoodAndLinksShop();
    await checkRankingChart();
    checkHistoryMarkup();
    await checkHistoryRangeFilter();
    await checkHistoryBatches();
    await checkHistoryEmptyStates();
    await checkHistoryControlsHiddenOnLoadFailure();
    await checkHistoryNoteIsNotRewrittenUnnecessarily();

    const harness = createHarness();
    await harness.settle();
    await harness.settle();

    const display = harness.element("display-food-choice");
    assert.strictEqual(
        display.children.length,
        CHOICES.length,
        "店铺列表没有全部渲染出来"
    );
    assert.strictEqual(
        harness.element("app-status").textContent,
        "",
        "启动不应产生错误状态：" + harness.element("app-status").textContent
    );

    // 折叠态没有输入框，展开之后别名、地点和标签三个输入框都要在。
    display.children.forEach((row, index) => {
        editChoiceButton(row).click();
        const expandedRow = harness.element("display-food-choice").children[index];
        const kinds = metaInputs(expandedRow).map((input) => input.dataset.metaKind).sort();
        assert.deepStrictEqual(
            kinds,
            ["aliases", "locations", "tags"],
            "第 " + index + " 家店铺展开后要有别名、地点和标签三个输入框，实际："
                + JSON.stringify(kinds)
        );
        editChoiceButton(expandedRow).click();
    });
    assert.strictEqual(
        display.children.length,
        CHOICES.length,
        "展开/收起不该改变列表条数"
    );
    display.children.forEach((row, index) => {
        assert.strictEqual(
            metaInputs(row).length,
            0,
            "第 " + index + " 张卡片收起后又出现了输入框"
        );
    });

    const kfcRow = display.children[0];
    assert.strictEqual(
        editChoiceButton(kfcRow).dataset.id,
        CHOICES[0].id,
        "「编辑」按钮要带上对应的店铺 id"
    );
    assert.ok(kfcRow.text().includes("肯德基"), "第一行应该是肯德基，实际：" + kfcRow.text());
    assert.ok(kfcRow.text().includes("KFC"), "已有别名应该渲染成标签块：" + kfcRow.text());
    assert.ok(kfcRow.text().includes("梅园"), "已有地点应该渲染成标签块：" + kfcRow.text());
    assert.ok(kfcRow.text().includes("快餐"), "已有标签应该渲染成标签块：" + kfcRow.text());

    const searchInput = harness.element("food-search-input");
    const results = harness.element("food-search-results");

    searchInput.value = "KFC";
    searchInput.dispatch("input");
    assert.ok(results.text().includes("肯德基"), "搜 KFC 应该出肯德基，实际：" + results.text());
    assert.ok(results.text().includes("别名 KFC"), "结果里要说明为什么命中：" + results.text());

    searchInput.value = "快餐";
    searchInput.dispatch("input");
    assert.strictEqual(results.children.length, 2, "「快餐」应该命中两个店铺：" + results.text());

    searchInput.value = "没有这个东西";
    searchInput.dispatch("input");
    assert.strictEqual(results.children.length, 1);
    assert.ok(results.text().includes("没有找到匹配的店铺"), "空结果要有提示：" + results.text());

    searchInput.value = "kfc 面";
    searchInput.dispatch("input");
    assert.ok(
        results.text().includes("没有同时匹配全部关键词"),
        "AND 落空时要提示已回退到 OR：" + results.text()
    );
    assert.ok(results.text().includes("肯德基") && results.text().includes("重庆小面"));

    searchInput.value = "";
    searchInput.dispatch("input");
    assert.ok(results.text().includes("输入关键词开始搜索"), "空输入要有引导文案：" + results.text());

    assert.ok(
        harness.element("food-history").text().includes("肯德基"),
        "历史记录没有渲染"
    );
    const rankingText = harness.element("food-ranking").text();
    assert.ok(
        rankingText.includes("肯德基") && rankingText.includes("1 次 · 50%"),
        "统计排名（条形图）没有渲染：" + rankingText
    );
    assert.strictEqual(harness.element("total-count").textContent, 2);
    assert.strictEqual(harness.element("unique-count").textContent, 2);

    console.log(
        "ok   - 渲染冒烟测试全部通过（" + CHOICES.length + " 家店铺、"
        + STATE.history.length + " 条历史、排行榜 12 家店铺）"
    );
}

main().catch((error) => {
    console.error("FAIL - " + error.message);
    process.exit(1);
});
