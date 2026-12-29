#!/usr/bin/env node
"use strict";

/*
 * PWA 的端到端接线测试：node tests/test_pwa_integration.js
 *
 * 别的测试各测一层（validation 的规则、store 的状态转换、database 的持久化、
 * prepare_pwa 的产物），这个测试回答一个它们都回答不了的问题：
 * **把这些文件按 dist/pwa/index.html 的真实顺序装进一个页面环境之后，应用到底能不能用。**
 *
 * 分层重构最容易出的问题就是"每层单测都过、装到一起不工作"：脚本顺序排错、
 * UMD 的全局名对不上、index.js 读的返回值形状和适配器给的不一致——
 * 这些在单层测试里全是绿的，只有把整套东西接起来才会暴露。
 *
 * 装载的是**真实的模块文件**（不是桩），数据层挂在**内存版 IndexedDB** 上，
 * DOM 用 tests/helpers/mini-dom.js 的极简桩。所以这不是浏览器回归测试：
 * 布局、CSS、真实焦点、Service Worker 的实际注册行为都不在覆盖范围内。
 * 它验证的是"接线"和"契约"。
 */

process.env.TZ = "Asia/Shanghai";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const DEFAULT_COUNT = require("../pwa/validation.js").DEFAULT_CHOICES.length;

const PROJECT_ROOT = path.join(__dirname, "..");
const DIST = path.join(PROJECT_ROOT, "dist", "pwa");

const { createDom } = require("./helpers/mini-dom.js");
const { createFakeIndexedDB } = require("./helpers/fake-indexeddb.js");

let checks = 0;
const failures = [];

async function test(name, body) {
    try {
        await body();
        checks += 1;
        console.log("ok   - " + name);
    } catch (error) {
        failures.push({ name: name, error: error });
        console.log("FAIL - " + name);
        console.log("       " + (error && error.message));
    }
}

function fail(message) {
    throw new Error(message);
}

/*
 * 把 sandbox（vm 上下文）里造出来的对象转成宿主 realm 的普通对象。
 *
 * 为什么需要：`vm.createContext` 里的模块有自己的 `Object.prototype`，
 * 直接对跨 realm 的对象做 `assert.deepStrictEqual` 会因为"原型不同"而失败，
 * 报错是 "same structure but are not reference-equal"——看着像数据不一致，
 * 其实结构完全一样。这是测试环境的产物，不是产品缺陷。
 *
 * JSON 往返既能对齐原型，又只保留可序列化的字段，正好是我们要比的形状。
 */
function plain(value) {
    return JSON.parse(JSON.stringify(value));
}

// --------------------------------------------------------------------------
// 装载
// --------------------------------------------------------------------------

/*
 * 从 dist/pwa/index.html 解析出脚本顺序。
 *
 * 这里刻意读**产物**而不是写死一份清单：脚本顺序是 prepare_pwa.py 生成的，
 * 写死清单等于把"生成器改了但测试没跟上"这种情况放过——而顺序错了正是
 * 这个测试要抓的问题之一。
 */
function readScriptOrder() {
    const html = fs.readFileSync(path.join(DIST, "index.html"), "utf8");
    const order = [];
    const pattern = /<script\s+src="([^"]+)"\s*><\/script>/g;
    let match = pattern.exec(html);
    while (match) {
        order.push(match[1]);
        match = pattern.exec(html);
    }
    return { html: html, order: order };
}

/*
 * 造一个"像浏览器"的 sandbox 并把模块按顺序装进去。
 *
 * 关键点是 `sandbox.window = sandbox`：这些模块是 UMD，浏览器分支走的是
 * `root.AppXxx = ...`，而 index.js 读的是裸全局名（`AppApi`、`document`）。
 * 让 window 指向 sandbox 本身，两边就落在同一个对象上，和浏览器里一致。
 *
 * 没有 `module`/`require` 也是故意的：模块的 UMD 会因此走浏览器分支，
 * 正是我们想测的那条。
 */
function createPage(options) {
    const settings = options || {};
    const dom = createDom();
    const fake = settings.indexedDB === undefined
        ? createFakeIndexedDB()
        : settings.indexedDB;
    const registrations = [];

    const sandbox = {
        console,
        setTimeout,
        clearTimeout,
        queueMicrotask,
        Promise,
        JSON,
        Object,
        Array,
        String,
        Number,
        Math,
        Date,
        Error,
        RegExp,
        Boolean,
        isFinite,
        Blob,
        URL: {
            createObjectURL: () => "blob:stub",
            revokeObjectURL: () => undefined
        },
        indexedDB: fake,
        document: dom.document,
        navigator: Object.assign({
            onLine: true,
            userAgent: "test"
        }, settings.storage === undefined ? {} : { storage: settings.storage }),
        location: settings.location || {
            protocol: "https:",
            hostname: "example.test",
            href: "https://example.test/pwa/"
        },
        history: {
            state: null,
            replaceState(nextState, _title, url) {
                this.state = nextState;
                if (url) sandbox.location.hash = url;
            },
            pushState(nextState, _title, url) {
                this.state = nextState;
                if (url) sandbox.location.hash = url;
            },
            back() {}
        },
        isSecureContext: settings.isSecureContext === undefined ? true : settings.isSecureContext,
        addEventListener() {},
        removeEventListener() {},
        confirm: settings.confirm === undefined ? () => true : settings.confirm,
        alert() {}
    };
    // UMD 的浏览器分支和 index.js 的裸全局名靠这一行对齐。
    sandbox.window = sandbox;
    sandbox.self = sandbox;
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);

    return {
        sandbox,
        dom,
        fake,
        registrations,
        settle: dom.settle,
        async load(order) {
            for (const name of order) {
                const file = path.join(DIST, name);
                const source = fs.readFileSync(file, "utf8");
                // 每个文件单独 runInContext：和浏览器按 <script> 逐个执行一致。
                // 文件名带上，语法错误时能一眼看出是哪个模块。
                vm.runInContext(source, sandbox, { filename: "dist/pwa/" + name });
            }
            await dom.settle();
        }
    };
}

function requireDist() {
    if (!fs.existsSync(path.join(DIST, "index.html"))) {
        // 不写成 "Cannot find module"：那是产物没构建，不是代码坏了。
        fail(
            "找不到 " + DIST + "/index.html。先运行：python3 tools/prepare_pwa.py"
        );
    }
}

// --------------------------------------------------------------------------
// 1. 模块接线
// --------------------------------------------------------------------------

async function checkModuleWiring() {
    const { order } = readScriptOrder();
    const page = createPage();
    await page.load(order);
    const sandbox = page.sandbox;

    for (const name of ["AppCasefold", "AppValidation", "AppStore", "AppDatabase", "AppText", "AppApi"]) {
        assert.ok(
            sandbox[name],
            name + " 没有挂到 window 上：UMD 的全局名和 index.js 读的名字对不上，"
            + "页面会在加载时就报 undefined"
        );
    }

    // 校验页面依赖的本地 API。
    const expected = [
        "saveDish", "deleteDish", "renameShop",
        "validateStateIntegrity", "setChoiceArchived", "setDishArchived",
        "updateShopMeta", "mergeShops", "splitShop",
        "listSnapshots", "restoreSnapshot",
        "initialize", "getState", "addChoice", "deleteChoice",
        "addChoiceAlias", "deleteChoiceAlias", "addChoiceLocation", "deleteChoiceLocation",
        "addChoiceTag", "deleteChoiceTag",
        "addHistory", "recordVisit", "updateHistory", "deleteHistory", "clearHistory",
        "previewImport", "applyImport", "fetchExport"
    ].sort();
    const actual = Object.keys(sandbox.AppApi).filter(function(key) {
        return key !== "database";
    }).sort();
    assert.deepStrictEqual(actual, expected, "AppApi 的方法集合和 api.js 的契约不一致");
}

// --------------------------------------------------------------------------
// 2. AppText 覆盖生效
// --------------------------------------------------------------------------

async function checkPwaTextOverride() {
    const { order } = readScriptOrder();
    // 让 initialize 失败：这样页面会渲染"不可用"文案，正好验证用的是哪一套。
    const brokenFactory = createFakeIndexedDB();
    brokenFactory.open = function() {
        throw new Error("故意让本地数据库打不开");
    };
    const page = createPage({ indexedDB: brokenFactory });
    await page.load(order);
    await page.settle(20);

    const message = page.dom.element("trend-summary").textContent;
    assert.strictEqual(
        message,
        page.sandbox.AppText.unavailable,
        "加载失败时要显示 PWA 版的文案（AppText.unavailable），说明 pwa-text.js 没生效"
    );
    // 这三样在手机上都不存在：照搬桌面版说法会让用户去找一个没有的东西。
    ["本地服务", "SQLite", "data/backups"].forEach(function(phrase) {
        assert.ok(
            message.indexOf(phrase) === -1,
            "PWA 版文案里出现了桌面版说法「" + phrase + "」：" + message
        );
    });
}

// --------------------------------------------------------------------------
// 3. 首次启动渲染
// --------------------------------------------------------------------------

async function checkShopDetails() {
    const page = createPage();
    await page.load(readScriptOrder().order);
    await page.settle(20);
    const { sandbox, dom } = page;
    const api = sandbox.AppApi;
    const { choice } = await api.addChoice("测试早点铺");
    await api.saveDish(choice.id, null, {name: "鲜虾小馄饨", rating: "good", comment: "少放葱"});
    await api.saveDish(choice.id, null, {name: "水饺", rating: "bad", comment: "太咸"});
    await sandbox.refreshState();

    sandbox.location.hash = "#shops";
    sandbox.renderRoute();
    const list = dom.element("display-food-choice");
    assert.match(list.text(), /测试早点铺好吃 1.*不好吃 1/);
    assert.doesNotMatch(list.text(), /少放葱|太咸/);
    assert.equal(dom.element("detail").hidden, true);
    dom.element("food-search-input").value = "鲜虾小馄饨";
    sandbox.renderFoodSearchResults();
    assert.match(dom.element("food-search-results").text(), /测试早点铺.*鲜虾小馄饨/);

    sandbox.location.hash = "#shops/" + choice.id;
    sandbox.renderRoute();
    assert.equal(dom.element("detail").hidden, false);
    assert.match(dom.element("dishes").text(), /好吃鲜虾小馄饨少放葱.*不好吃水饺太咸/);
    assert.equal((await api.getState()).history.length, 0);
    sandbox.selectFoodChoice(choice.name);
    assert.match(dom.element("recommendations").textContent, /鲜虾小馄饨/);
    assert.doesNotMatch(dom.element("recommendations").textContent, /水饺/);
    await sandbox.confirmFoodChoice();
    const dialog = dom.element("meal-dialog");
    assert.equal(dialog.open, true, "首页确认对有菜品的店应打开用餐选择器");
    const options = dom.element("meal-options").children;
    assert.ok(options.length >= 2, "选择器要同时列出餐厅和菜品");
    options[0].click();
    dom.element("save-meal").click();
    await page.settle(20);
    assert.equal(dialog.open, false, "记录完成后选择器要关闭");
    const confirmed = await api.getState();
    assert.equal(confirmed.history.length, 1);
    assert.equal(confirmed.history[0].food, choice.name);
    assert.equal(confirmed.history[0].shopId, choice.id, "选餐厅要带上店铺 id");
    await api.renameShop(choice.id, "新店名");
    await api.addHistory("新店名");
    await sandbox.refreshState();
    assert.equal(sandbox.buildRanking()[0].count, 2);
    assert.equal(sandbox.buildRanking()[0].food, "新店名");
}

// 有菜品的店从详情页打开选择器，选餐厅/菜品分别写对应名字和同一个 shopId；
// 没菜品的店直接记录；首页确认复用同一选择器；编辑历史保留 shopId。
async function checkMealPickerAndHistoryFlows() {
    const page = createPage();
    await page.load(readScriptOrder().order);
    await page.settle(20);
    const { sandbox, dom } = page;
    const api = sandbox.AppApi;

    const shop = (await api.addChoice("测试面馆")).choice;
    await api.saveDish(shop.id, null, {name: "牛肉面", rating: "good", comment: "汤浓"});
    await api.saveDish(shop.id, null, {name: "拌面", rating: "bad", comment: "太咸"});
    const emptyShop = (await api.addChoice("测试空店")).choice;
    await sandbox.refreshState();

    sandbox.location.hash = "#shops/" + shop.id;
    sandbox.renderRoute();
    const recordButton = dom.element("record-shop");
    recordButton.dispatch("click", { currentTarget: recordButton });
    await page.settle(20);

    const dialog = dom.element("meal-dialog");
    assert.equal(dialog.open, true, "有菜品的店点「记录一次用餐」要打开选择器");
    assert.equal(dom.element("meal-shop").textContent, "测试面馆");
    const options = dom.element("meal-options").children;
    assert.equal(options.length, 3, "选择器要列出餐厅和两道菜");
    assert.match(options[0].text(), /餐厅.*测试面馆/);
    assert.match(dom.element("meal-options").text(), /牛肉面/);
    assert.match(dom.element("meal-options").text(), /拌面/);

    options[0].click();
    dom.element("save-meal").click();
    await page.settle(20);
    assert.equal(dialog.open, false, "记录成功后选择器要关闭");
    let state = await api.getState();
    let record = state.history.find(function(item) { return item.food === "测试面馆"; });
    assert.ok(record, "选餐厅要记录餐厅名");
    assert.equal(record.shopId, shop.id, "选餐厅要带上店铺 id");

    recordButton.dispatch("click", { currentTarget: recordButton });
    await page.settle(20);
    const dishOption = dom.element("meal-options").children.find(function(button) {
        return button.text().indexOf("牛肉面") !== -1;
    });
    assert.ok(dishOption, "选择器里要有菜品选项");
    dishOption.click();
    dom.element("meal-options").children.find(button => button.text().includes("拌面")).click();
    dom.element("meal-temporary").value = "临时小菜";
    dom.element("add-meal-temporary").click();
    dom.element("meal-note").value = "午餐测试";
    assert.equal((await api.getState()).history.length, 1, "草稿未保存时不写历史");
    dom.element("save-meal").click();
    await page.settle(20);
    state = await api.getState();
    record = state.history.find(function(item) { return item.food === "牛肉面"; });
    assert.ok(record, "选菜品要记录菜名");
    assert.equal(record.shopId, shop.id, "选菜品要带上同一个店铺 id");
    assert.equal(record.items.length, 3);
    assert.equal(record.items[1].name, "拌面");
    assert.equal(record.items[2].dishId, null);
    assert.equal(record.items[2].name, "临时小菜");
    assert.equal(record.note, "午餐测试");
    assert.equal(state.history.length, 2, "多道菜只写一条用餐记录");

    // 没有菜品的店铺直接记录餐厅，不打开选择器。
    sandbox.location.hash = "#shops/" + emptyShop.id;
    sandbox.renderRoute();
    const emptyRecordButton = dom.element("record-shop");
    emptyRecordButton.dispatch("click", { currentTarget: emptyRecordButton });
    await page.settle(20);
    assert.equal(dialog.open, true, "没有菜品仍可输入临时菜品和备注");
    dom.element("save-meal").click();
    await page.settle(20);
    assert.equal(dialog.open, false);
    state = await api.getState();
    record = state.history.find(function(item) { return item.food === "测试空店"; });
    assert.ok(record, "没有菜品的店要直接记录餐厅");
    assert.equal(record.shopId, emptyShop.id, "直接记录也要带上店铺 id");

    // 首页确认复用同一个选择器。
    sandbox.location.hash = "#home";
    sandbox.renderRoute();
    sandbox.selectFoodChoice(shop.name);
    await sandbox.confirmFoodChoice();
    assert.equal(dialog.open, true, "首页确认对有菜品的店要打开同一个选择器");
    assert.equal(dom.element("meal-shop").textContent, "测试面馆");
    const homeDishOption = dom.element("meal-options").children.find(function(button) {
        return button.text().indexOf("拌面") !== -1;
    });
    assert.ok(homeDishOption, "首页选择器里也要有菜品");
    homeDishOption.click();
    dom.element("save-meal").click();
    await page.settle(20);
    state = await api.getState();
    const homeRecord = state.history.find(function(item) { return item.food === "拌面"; });
    assert.ok(homeRecord, "首页选菜品要记录菜名");
    assert.equal(homeRecord.shopId, shop.id, "首页选菜品也要带上店铺 id");

    // 编辑历史改菜名仍保留原 shopId，不从所属店铺上掉下来。
    const dishRecord = state.history.find(function(item) { return item.food === "牛肉面"; });
    const historyRow = dom.element("food-history").children.find(function(row) {
        return row.dataset.id === dishRecord.id;
    });
    assert.ok(historyRow, "历史列表里要有刚记录的菜品");
    const editButton = historyRow.descendants().find(function(node) {
        return node.tagName === "BUTTON" && node.textContent === "编辑";
    });
    assert.ok(editButton, "可编辑的历史记录要有编辑按钮");
    editButton.click();
    const foodInput = historyRow.descendants().find(function(node) {
        return node.tagName === "INPUT" && node.type === "text";
    });
    assert.ok(foodInput, "编辑态要有食物输入框");
    foodInput.value = "牛肉面加辣";
    const saveButton = historyRow.descendants().find(function(node) {
        return node.tagName === "BUTTON" && node.textContent === "保存";
    });
    assert.ok(saveButton, "编辑态要有保存按钮");
    saveButton.click();
    await page.settle(20);
    state = await api.getState();
    const edited = state.history.find(function(item) { return item.id === dishRecord.id; });
    assert.ok(edited, "编辑后历史记录还在");
    assert.equal(edited.food, "牛肉面加辣");
    assert.equal(edited.items[0].dishId, dishRecord.items[0].dishId);
    assert.equal(edited.items[1].name, "拌面");
    assert.equal(edited.items[2].name, "临时小菜");
    assert.equal(edited.note, "午餐测试");
    assert.equal(edited.shopId, shop.id, "编辑历史不能把记录从店铺上摘下来");

    // 首页「最近吃过」对菜品记录同时显示菜名和店铺名，并仍按 shopId 链接。
    sandbox.location.hash = "#home";
    sandbox.renderRoute();
    const recent = dom.element("recent");
    const recentDishRow = recent.children.find(function(row) {
        return row.text().indexOf("牛肉面加辣") !== -1;
    });
    assert.ok(recentDishRow, "最近吃过要显示历史里的菜名：" + recent.text());
    assert.match(recentDishRow.text(), /牛肉面加辣、拌面、临时小菜 · 测试面馆/, "菜品记录应显示菜名与所属店铺名");
    const opened = [];
    sandbox.openShop = function(id) { opened.push(id); };
    const recentButton = recentDishRow.descendants().find(function(node) {
        return node.tagName === "BUTTON";
    });
    assert.ok(recentButton, "有对应店铺的历史记录要可点击");
    recentButton.click();
    assert.deepEqual(opened, [shop.id], "最近吃过的记录要按 shopId 打开所属店铺");
}

async function checkFirstRunRenders() {
    const { order } = readScriptOrder();
    const page = createPage();
    await page.load(order);
    await page.settle(20);

    const cards = page.dom.element("display-food-choice");
    assert.strictEqual(
        cards.children.length, DEFAULT_COUNT,
        "首次启动要播种并渲染默认候选项，实际渲染了 " + cards.children.length + " 个"
    );
    // 真的进了渲染流程，而不是停在空壳上。
    assert.ok(
        page.dom.element("total-count").textContent !== "",
        "统计数字没有渲染，页面可能停在初始化之前"
    );
}

// --------------------------------------------------------------------------
// 4. 完整业务流（走真实 AppApi + 真实 IndexedDB）
// --------------------------------------------------------------------------

async function checkBusinessFlow() {
    const { order } = readScriptOrder();
    const page = createPage();
    await page.load(order);
    const api = page.sandbox.AppApi;

    const initial = await api.initialize();
    assert.strictEqual(initial.choices.length, DEFAULT_COUNT, "初始化要有默认候选项");
    assert.ok(
        initial.migrationWarning === null || initial.migrationWarning === undefined,
        "PWA 版不做浏览器 v1 迁移，不该有迁移警告"
    );

    // 返回形状逐个对：index.js 直接读这些字段。
    const added = await api.addChoice("  测试餐厅  ");
    assert.ok(added && added.choice, "addChoice 要返回 {choice}");
    assert.strictEqual(added.choice.name, "测试餐厅", "名字要规范化");
    const choiceId = added.choice.id;

    const alias = await api.addChoiceAlias(choiceId, "KFC");
    assert.deepStrictEqual(
        Object.keys(alias).sort(), ["alias"],
        "addChoiceAlias 要返回 {alias: {id, alias}}"
    );
    assert.deepStrictEqual(
        plain(alias.alias), { id: alias.alias.id, alias: "KFC" },
        "index.js 读的是 added.alias.id，形状错了就取不到"
    );

    const location = await api.addChoiceLocation(choiceId, "梅园");
    assert.deepStrictEqual(
        Object.keys(location).sort(), ["location"],
        "addChoiceLocation 要返回 {location: {id, location}}"
    );
    assert.deepStrictEqual(
        plain(location.location), { id: location.location.id, location: "梅园" },
        "index.js 读的是 added.location.id，形状错了就取不到"
    );

    const tag = await api.addChoiceTag(choiceId, "快餐");
    assert.deepStrictEqual(
        Object.keys(tag).sort(), ["tag"],
        "addChoiceTag 要返回 {tag: {id, tag}}"
    );

    const history = await api.addHistory("测试餐厅");
    assert.ok(history && history.record, "addHistory 要返回 {record}");
    ["id", "food", "selectedAt", "editable", "deletable"].forEach(function(field) {
        assert.ok(
            history.record[field] !== undefined,
            "历史记录缺字段 " + field + "：index.js 靠 editable/deletable 决定显示哪些按钮"
        );
    });
    assert.strictEqual(history.record.editable, true);

    const state = await api.getState();
    assert.strictEqual(state.choices.length, DEFAULT_COUNT + 1, "getState 要能看到刚加的候选项");
    const found = state.choices.find(function(choice) { return choice.id === choiceId; });
    assert.deepStrictEqual(plain(found.aliases), [{ id: alias.alias.id, alias: "KFC" }]);
    assert.deepStrictEqual(plain(found.locations), [{ id: location.location.id, location: "梅园" }]);
    assert.deepStrictEqual(plain(found.tags), [{ id: tag.tag.id, tag: "快餐" }]);
    assert.strictEqual(state.history.length, 1);

    const newTime = new Date(Date.now() - 3600000).toISOString();
    const updated = await api.updateHistory(history.record.id, "麦当劳", newTime);
    assert.strictEqual(updated.record.food, "麦当劳");
    assert.strictEqual(updated.record.selectedAt, newTime);

    // 这几个删除的返回形状也要对：index.js 用 result.deleted 判断成功。
    assert.deepStrictEqual(plain(await api.deleteChoiceAlias(choiceId, alias.alias.id)),
        { deleted: true });
    assert.deepStrictEqual(plain(await api.deleteChoiceLocation(choiceId, location.location.id)),
        { deleted: true });
    assert.deepStrictEqual(plain(await api.deleteChoiceTag(choiceId, tag.tag.id)),
        { deleted: true });
    assert.deepStrictEqual(plain(await api.deleteHistory(history.record.id)),
        { deleted: true });

    // 删候选项不能动历史：吃过什么是发生过的事。
    await api.addHistory("测试餐厅");
    await api.deleteChoice(choiceId);
    const afterDelete = await api.getState();
    assert.strictEqual(afterDelete.choices.length, DEFAULT_COUNT);
    assert.strictEqual(
        afterDelete.history.length, 1,
        "删候选项不该连带删历史记录"
    );
}

// --------------------------------------------------------------------------
// 5. 错误消息原样透出
// --------------------------------------------------------------------------

async function checkErrorMessagesSurface() {
    const { order } = readScriptOrder();
    const page = createPage();
    await page.load(order);
    const api = page.sandbox.AppApi;
    await api.initialize();

    let thrown = null;
    try {
        await api.addChoice(page.sandbox.AppValidation.DEFAULT_CHOICES[0]);
    } catch (error) {
        thrown = error;
    }
    assert.ok(thrown, "重复候选项必须被拒绝");
    // index.js 直接把 error.message 显示给用户：包装成"数据库操作失败"
    // 等于把"为什么被拒绝"这个信息弄丢了。
    assert.strictEqual(thrown.message, "不能添加重复的食物");

    let missing = null;
    try {
        await api.deleteChoice(999999);
    } catch (error) {
        missing = error;
    }
    assert.ok(missing && missing.message === "候选项不存在");
}

// --------------------------------------------------------------------------
// 6. 导出 / 导入闭环
// --------------------------------------------------------------------------

async function checkExportImportRoundTrip() {
    const { order } = readScriptOrder();
    const page = createPage();
    await page.load(order);
    const api = page.sandbox.AppApi;
    await api.initialize();
    const choice = (await api.addChoice("测试寿司")).choice;
    await api.addChoiceAlias(choice.id, "sushi");
    await api.addChoiceLocation(choice.id, "梅园");
    await api.addChoiceTag(choice.id, "日料");
    await api.addHistory("测试寿司");

    const exported = await api.fetchExport();
    assert.ok(exported.blob, "fetchExport 要返回 blob");
    assert.match(
        exported.filename,
        /^what-should-we-eat-\d{4}-\d{2}-\d{2}\.json$/,
        "导出文件名要和桌面版同一套命名，实际是 " + exported.filename
    );

    const text = await exported.blob.text();
    const payload = JSON.parse(text);
    assert.strictEqual(payload.app, "what-should-we-eat");
    assert.strictEqual(payload.schemaVersion, 5);
    const sushi = payload.shops.find(function(entry) { return entry.name === "测试寿司"; });
    assert.deepStrictEqual(plain(sushi), {
        id: sushi.id, position: DEFAULT_COUNT, name: "测试寿司", kind: "shop",
        locations: ["梅园"], parentId: null, brand: null,
        aliases: ["sushi"], tags: ["日料"], archived: false, dishes: []
    });
    assert.deepStrictEqual(
        Object.keys(payload.history[0]).sort(),
        ["id", "items", "note", "selectedAt", "shopId", "spotNameSnapshot"],
        "v5 导出历史只包含稳定字段与快照：editable/deletable/food 是派生字段"
    );

    // previewImport 的入参是 File：只要有 text() 就够，index.js 传的就是它。
    const file = { text: async function() { return text; } };
    const preview = await api.previewImport(file);
    assert.ok(preview.payload, "previewImport 要回传解析后的 payload");
    const summary = preview.preview.summary;
    [
        "choiceCount", "historyCount", "aliasCount", "locationCount", "tagCount",
        "invalidCount", "duplicateCount", "existingChoiceCount", "historyIdConflictCount"
    ].forEach(function(field) {
        assert.strictEqual(
            typeof summary[field], "number",
            "预览摘要缺字段 " + field + "：index.js 的预览会显示 undefined"
        );
    });
    assert.ok(summary.locationCount >= 1, "预览摘要要统计导出的地点");
    // 这份备份就是刚导出的，所以候选项全都"已存在"，历史 id 全都"内容相同"。
    assert.strictEqual(summary.existingChoiceCount, summary.choiceCount);
    assert.strictEqual(summary.historyIdConflictCount, 0);

    const applied = await api.applyImport(preview.payload, "merge");
    assert.ok(applied.state, "applyImport 要返回最新 state");
    [
        "insertedAliasCount", "insertedLocationCount", "insertedTagCount",
        "skippedMetaCount", "skippedConflictCount"
    ].forEach(function(field) {
        assert.strictEqual(
            typeof applied.summary[field], "number",
            "导入摘要缺字段 " + field
        );
    });
    // 幂等：同一份备份再导一次，候选项、别名、地点和标签都不翻倍。
    assert.strictEqual(applied.summary.insertedChoiceCount, 0);
    assert.strictEqual(applied.summary.insertedAliasCount, 0);
    assert.strictEqual(applied.summary.insertedLocationCount, 0);
    assert.strictEqual(applied.summary.insertedTagCount, 0);
    assert.strictEqual(applied.state.choices.length, DEFAULT_COUNT + 1);
}

// --------------------------------------------------------------------------
// 7. 覆盖导入的 snapshot 必须是字符串
// --------------------------------------------------------------------------

async function checkReplaceImportSnapshotIsString() {
    const { order } = readScriptOrder();
    const page = createPage();
    await page.load(order);
    const api = page.sandbox.AppApi;
    await api.initialize();
    await api.addHistory("Yam and egg");

    const payload = {
        app: "what-should-we-eat",
        schemaVersion: 2,
        choices: [{ name: "甲", aliases: [], tags: [] }],
        history: []
    };
    const result = await api.applyImport(payload, "replace");
    // index.js 做 `"覆盖前的数据已备份到 " + summary.snapshot`：
    // 给对象会渲染成 [object Object]，用户看到的就是一句坏掉的话。
    assert.strictEqual(
        typeof result.summary.snapshot, "string",
        "覆盖导入的 summary.snapshot 必须是字符串，实际是 " + typeof result.summary.snapshot
    );
    assert.strictEqual(result.state.choices.length, 1);
    assert.strictEqual(result.state.history.length, 0);
}

// --------------------------------------------------------------------------
// 8. 持久化：关掉页面再打开
// --------------------------------------------------------------------------

async function checkPersistenceAcrossReopen() {
    const { order } = readScriptOrder();
    const fake = createFakeIndexedDB();

    const first = createPage({ indexedDB: fake });
    await first.load(order);
    const choice = (await first.sandbox.AppApi.addChoice("测试小笼包")).choice;
    await first.sandbox.AppApi.addHistory("测试小笼包");
    // 模拟关掉页面：连接放掉，但存储（fake）留着。
    first.sandbox.AppDatabase.closeAndReset
        ? first.sandbox.AppDatabase.closeAndReset()
        : null;
    for (const connection of fake.connections || []) {
        if (connection && typeof connection.close === "function") {
            connection.close();
        }
    }

    const second = createPage({ indexedDB: fake });
    await second.load(order);
    const reopened = await second.sandbox.AppApi.initialize();
    assert.ok(
        reopened.choices.some(function(item) { return item.id === choice.id; }),
        "重开页面后手动添加的候选项要还在"
    );
    // 关键：不能把"库已经有数据"误判成"首次启动"而重新播种一遍。
    assert.strictEqual(
        reopened.choices.length, DEFAULT_COUNT + 1,
        "重开页面不该重新播种默认候选项，实际有 " + reopened.choices.length + " 个"
    );
    assert.strictEqual(reopened.history.length, 1, "历史记录也要还在");
}

// --------------------------------------------------------------------------
// 9. bootstrap.js 在不支持 Service Worker 的环境里不能炸
// --------------------------------------------------------------------------

async function checkBootstrapWithoutServiceWorker() {
    const { order } = readScriptOrder();
    // navigator 上没有 serviceWorker：老浏览器、或明文 HTTP 下的某些实现。
    // 应用必须照常可用，只是没有离线能力。
    const page = createPage();
    await page.load(order);
    await page.settle(5);

    assert.ok(
        page.sandbox.AppApi,
        "bootstrap.js 不该影响 AppApi 的装载"
    );
    // 页面主体仍然渲染出来了。
    assert.strictEqual(page.dom.element("display-food-choice").children.length, DEFAULT_COUNT);
}

// --------------------------------------------------------------------------
// 10. 持久化存储申请：有就调，没有也不炸
// --------------------------------------------------------------------------

/*
 * 这三条守的是同一件事：persist() 是"锦上添花"，不能因为拿不到它就让页面起不来。
 *
 * persist() 是尽力申请，缺失、返回 false、异步拒绝或同步抛错都不能阻断启动。
 */
async function checkPersistRequestedWhenAvailable() {
    const { order } = readScriptOrder();
    let calls = 0;
    const page = createPage({
        storage: {
            persist() {
                calls += 1;
                return Promise.resolve(true);
            }
        }
    });
    await page.load(order);
    await page.settle(5);

    assert.strictEqual(
        calls,
        1,
        "有 navigator.storage.persist 时应该调用它一次；"
        + "漏掉的后果是数据停在 best-effort，浏览器可以静默清除"
    );
}

async function checkPersistRejectionDoesNotBreakPage() {
    const { order } = readScriptOrder();
    // 被拒绝是最常见的结果（Chrome 按站点互动程度自动判定），
    // 也可能是直接抛错。两种情况都不许影响应用可用性。
    const page = createPage({
        storage: {
            persist() {
                return Promise.reject(new Error("denied"));
            }
        }
    });
    await page.load(order);
    await page.settle(5);

    assert.ok(page.sandbox.AppApi, "persist() 被拒绝后 AppApi 仍应装好");
    assert.strictEqual(
        page.dom.element("display-food-choice").children.length,
        DEFAULT_COUNT,
        "persist() 被拒绝后页面仍应正常渲染"
    );
}

async function checkPersistMissingDoesNotBreakPage() {
    const { order } = readScriptOrder();
    // 明文 HTTP（非安全上下文）下 navigator.storage.persist 不存在；
    // 老浏览器、无痕模式也可能没有。这正是用户第一次真机测试的环境。
    const page = createPage();
    await page.load(order);
    await page.settle(5);

    assert.ok(page.sandbox.AppApi, "没有 persist() 时 AppApi 仍应装好");
    assert.strictEqual(
        page.dom.element("display-food-choice").children.length,
        DEFAULT_COUNT,
        "没有 persist() 时页面仍应正常渲染（明文 HTTP 下的手机就是这个情形）"
    );
}

async function checkPersistFalseDoesNotBreakPage() {
    const { order } = readScriptOrder();
    const page = createPage({ storage: { persist() { return Promise.resolve(false); } } });
    await page.load(order);
    await page.settle(5);
    assert.strictEqual(page.dom.element("display-food-choice").children.length, DEFAULT_COUNT);
}

async function checkPersistSynchronousThrowDoesNotBreakPage() {
    const { order } = readScriptOrder();
    const page = createPage({ storage: { persist() { throw new Error("unavailable"); } } });
    await page.load(order);
    await page.settle(5);
    assert.strictEqual(page.dom.element("display-food-choice").children.length, DEFAULT_COUNT);
}

async function checkPersistSkippedInInsecureContext() {
    const { order } = readScriptOrder();
    let calls = 0;
    const page = createPage({
        isSecureContext: false,
        location: { protocol: "http:", hostname: "192.168.1.2", href: "http://192.168.1.2/" },
        storage: { persist() { calls += 1; return Promise.resolve(true); } }
    });
    await page.load(order);
    await page.settle(5);
    assert.strictEqual(calls, 0, "非安全 LAN HTTP 上不申请持久化");
    assert.strictEqual(page.dom.element("display-food-choice").children.length, DEFAULT_COUNT);
}

// --------------------------------------------------------------------------
// 11. index.html 的脚本顺序和模块依赖一致
// --------------------------------------------------------------------------
async function checkScriptOrderMatchesDependencies() {
    const { order, html } = readScriptOrder();

    assert.ok(
        order.indexOf("api.js") === -1,
        "产物里不能出现 api.js：静态托管上没有本机 Python 服务，它一定 404"
    );

    // 依赖顺序：每个模块都必须在它读取的全局对象之后加载。
    // 用相对顺序断言而不是写死整个数组，避免以后插入无关脚本就失败。
    const dependencies = [
        // [后加载的文件, 必须先加载的文件]
        ["validation.js", "casefold.js"],
        ["store.js", "validation.js"],
        ["database.js", "store.js"],
        ["api-local.js", "database.js"],
        ["index.js", "api-local.js"],
        // pwa-text.js 定义 window.AppText，而 index.js 在**加载时**就合并它。
        ["index.js", "pwa-text.js"],
        ["bootstrap.js", "index.js"]
    ];
    dependencies.forEach(function(pair) {
        const later = order.indexOf(pair[0]);
        const earlier = order.indexOf(pair[1]);
        assert.ok(
            later !== -1 && earlier !== -1,
            "index.html 里找不到 " + pair[0] + " 或 " + pair[1]
        );
        assert.ok(
            earlier < later,
            pair[1] + " 必须排在 " + pair[0] + " 之前，实际顺序是 " + order.join(" → ")
        );
    });

    // 手机上不许出现桌面版的说法（prepare_pwa.py 也查，两边都守住）。
    assert.ok(html.indexOf("SQLite") === -1, "产物 index.html 里还留着 SQLite 字样");
}

// --------------------------------------------------------------------------

async function checkRenameHistory() {
    const page = createPage();
    await page.load(readScriptOrder().order);
    await page.settle(20);
    const { sandbox, dom } = page;
    const api = sandbox.AppApi;
    const shop = (await api.addChoice("豆花店")).choice;
    await api.addHistory(shop.name, shop.id);
    await sandbox.refreshState();
    sandbox.location.hash = "#shops/" + shop.id;
    sandbox.renderRoute();
    const editor = dom.element("shop-editor");
    for (const sync of [true, false]) {
        editor.descendants().find(el => el.textContent === "改名").click();
        const checkbox = editor.descendants().find(el => el.type === "checkbox");
        assert.equal(checkbox.checked, true);
        assert.match(editor.text(), /同步 1 条/);
        checkbox.checked = sync;
        editor.descendants().find(el => el.getAttribute("aria-label") === "修改店名").value =
            sync ? "豆花铺" : "新豆花铺";
        editor.descendants().find(el => el.textContent === "保存").click();
        await page.settle(20);
        assert.equal((await api.getState()).history[0].food, "豆花铺");
    }
    const target = (await api.addChoice("总店")).choice;
    await api.addHistory("新豆花铺", shop.id);
    await api.mergeShops(shop.id, target.id, { updateHistory: true });
    const rows = (await api.getState()).history;
    assert.ok(rows.some(row => row.food === "豆花铺"));
    const moved = rows.find(row => row.food === "总店");
    await api.splitShop(target.id, { name: "分店", historyIds: [moved.id], updateHistory: true });
    assert.equal((await api.getState()).history.find(row => row.id === moved.id).food, "分店");
}

async function checkPhase2ApiContract() {
    const { order } = readScriptOrder();
    const page = createPage();
    await page.load(order);
    await page.settle(20);
    const api = page.sandbox.AppApi;

    const a = (await api.addChoice("源店甲")).choice;
    const b = (await api.addChoice("目标店乙")).choice;
    await api.updateShopMeta(a.id, { kind: "shop", brand: "测试品牌" });
    await api.setChoiceArchived(a.id, true);
    await api.saveDish(a.id, null, { name: "招牌饭", rating: "good", comment: "不错" });
    const dishId = (await api.getState()).choices.find(c => c.id === a.id).dishes[0].id;
    await api.setDishArchived(a.id, dishId, true);
    await api.addHistory("招牌饭", a.id);

    await assert.rejects(
        () => api.updateShopMeta(a.id, { parentId: a.id }),
        /店铺父级不能引用自身/
    );
    const merged = await api.mergeShops(a.id, b.id);
    assert.strictEqual(typeof merged.snapshot, "string");
    assert.strictEqual(merged.report.movedHistoryCount, 1);

    const movedVisit = (await api.getState()).history.find(h => h.shopId === b.id);
    const split = await api.splitShop(b.id, {
        name: "分店丙",
        historyIds: [movedVisit.id]
    });
    assert.strictEqual(typeof split.snapshot, "string");
    assert.strictEqual(split.report.warnings[0].code, "visit_moved_dish_stayed");
    assert.deepStrictEqual(plain(await api.validateStateIntegrity()), { valid: true, issues: [] });
}
async function checkPhase3BEndToEnd() {
    const { order } = readScriptOrder();
    const page = createPage();
    await page.load(order);
    await page.settle(20);
    const { sandbox, dom } = page;
    const api = sandbox.AppApi;

    // 1. 建立食堂 -> 修改属性 -> 在食堂详情添加档口（继承地点）。
    const canteen = (await api.addChoice("集成测试食堂")).choice;
    await api.addChoiceLocation(canteen.id, "测试园");
    await sandbox.refreshState();
    sandbox.location.hash = "#shops/" + canteen.id;
    sandbox.renderRoute();

    dom.element("shop-meta-section").descendants().find(el => el.textContent === "编辑属性").click();
    dom.element("shop-meta-kind").value = "canteen";
    dom.element("shop-meta-brand").value = "测试餐饮";
    dom.element("shop-meta-form").dispatch("submit", { preventDefault() {} });
    await page.settle(20);
    assert.equal(dom.element("shop-meta-dialog").open, false);
    let state = await api.getState();
    const savedCanteen = state.choices.find(c => c.id === canteen.id);
    assert.equal(savedCanteen.kind, "canteen");
    assert.equal(savedCanteen.brand, "测试餐饮");
    assert.equal(dom.element("shop-children-section").hidden, false);

    // 内联添加档口。
    const childrenSection = dom.element("shop-children-section");
    childrenSection.descendants().find(el => el.textContent === "＋ 添加档口").click();
    const stallInput = childrenSection.descendants().find(el => el.getAttribute("aria-label") === "档口名称");
    stallInput.value = "一楼牛肉粉档";
    childrenSection.descendants().find(el => el.textContent === "添加").click();
    await page.settle(25);
    state = await api.getState();
    const stall = state.choices.find(c => c.name === "一楼牛肉粉档");
    assert.ok(stall, "应创建档口");
    assert.equal(stall.kind, "stall");
    assert.equal(stall.parentId, canteen.id);
    assert.deepEqual(plain(stall.locations.map(l => l.location)), ["测试园"]);

    // 2. 四档评价与菜品归档/恢复。
    sandbox.location.hash = "#shops/" + stall.id;
    sandbox.renderRoute();
    dom.element("new-dish").click();
    dom.element("dish-name").value = "原汤粉";
    dom.element("dish-form").elements.rating.value = "neutral";
    dom.element("comment").value = "汤清";
    dom.element("dish-form").dispatch("submit", { preventDefault() {} });
    await page.settle(20);

    dom.element("new-dish").click();
    dom.element("dish-name").value = "新品粉";
    dom.element("dish-form").elements.rating.value = "unrated";
    dom.element("comment").value = "";
    dom.element("dish-form").dispatch("submit", { preventDefault() {} });
    await page.settle(20);

    assert.equal(dom.element("dish-filters").children.find(b => b.dataset.value === "neutral").textContent, "一般 1");
    assert.equal(dom.element("dish-filters").children.find(b => b.dataset.value === "unrated").textContent, "未评价 1");

    // 归档「原汤粉」，确认从用餐选择器消失，再恢复。
    const brothBtn = dom.element("dishes").descendants().find(el => el.tagName === "BUTTON" && el.text().includes("原汤粉"));
    brothBtn.click();
    dom.element("archive-dish").click();
    await page.settle(20);
    assert.equal(dom.element("dish-filters").children.find(b => b.dataset.value === "archived").textContent, "已归档 1");
    await sandbox.openMealDialog(stall.id);
    assert.ok(!dom.element("meal-options").text().includes("原汤粉"), "已归档菜品不能出现在用餐选择器");
    sandbox.cancelMeal();

    dom.element("dish-filters").children.find(b => b.dataset.value === "archived").click();
    dom.element("dishes").descendants().find(el => el.tagName === "BUTTON" && el.text().includes("原汤粉")).click();
    dom.element("archive-dish").click();
    await page.settle(20);
    assert.equal(dom.element("dish-filters").children.find(b => b.dataset.value === "archived").textContent, "已归档 0");

    // 3. 归档/恢复店铺，检查概览统计与已归档列表。
    dom.element("shop-meta-section").descendants().find(el => el.textContent === "归档").click();
    await page.settle(20);
    assert.equal((await api.getState()).choices.find(c => c.id === stall.id).archived, true);
    assert.match(dom.element("overview").textContent, /含归档 1 家/);
    dom.element("shop-meta-section").descendants().find(el => el.textContent === "恢复").click();
    await page.settle(20);
    assert.equal((await api.getState()).choices.find(c => c.id === stall.id).archived, false);

    // 4. 记录用餐 -> 通过 split-dialog 拆分新店 -> 验证快照与警告及完整性。
    await api.recordVisit({ shopId: stall.id, items: [{ dishId: (await api.getState()).choices.find(c => c.id === stall.id).dishes.find(d => d.name === "原汤粉").id, name: "原汤粉" }], note: "拆分测试" });
    await sandbox.refreshState();
    sandbox.location.hash = "#shops/" + stall.id;
    sandbox.renderRoute();

    const snapBeforeSplit = (await api.listSnapshots()).length;
    dom.element("shop-meta-section").descendants().find(el => el.textContent === "拆分新店").click();
    dom.element("split-name").value = "二楼拌粉档";
    dom.element("split-kind").value = "stall";
    dom.element("split-parent").value = String(canteen.id);
    // 勾选历史记录但不勾选原汤粉菜品 -> 断开 dishId，保留菜名。
    const splitHistCb = dom.element("split-history").descendants().find(n => n.type === "checkbox");
    splitHistCb.checked = true;
    splitHistCb.dispatch("change");
    const splitLocRow = dom.element("split-locations").children[0];
    const [copyLocCb, removeLocCb] = splitLocRow.descendants().filter(n => n.type === "checkbox");
    copyLocCb.checked = true;
    copyLocCb.dispatch("change");
    removeLocCb.checked = true;
    removeLocCb.dispatch("change");
    dom.element("confirm-split").click();
    await page.settle(25);
    assert.equal(dom.element("split-dialog").open, false);
    assert.equal((await api.listSnapshots()).length, snapBeforeSplit + 1);
    state = await api.getState();
    const createdStall = state.choices.find(c => c.name === "二楼拌粉档");
    assert.ok(createdStall);
    assert.equal(sandbox.location.hash, "#shops/" + createdStall.id);
    const movedVisit = state.history.find(h => h.note === "拆分测试");
    assert.equal(movedVisit.shopId, createdStall.id);
    assert.equal(movedVisit.spotNameSnapshot, "二楼拌粉档");
    assert.equal(movedVisit.items[0].dishId, null);
    assert.equal(movedVisit.items[0].name, "原汤粉");
    assert.equal(state.choices.find(c => c.id === stall.id).locations.length, 0);

    // 5. 通过 merge-dialog 合并回一楼牛肉粉档，验证快照、冲突保留目标与完整性。
    await api.saveDish(createdStall.id, null, { name: "原汤粉", rating: "bad", comment: "分档版", archived: false });
    await sandbox.refreshState();
    sandbox.location.hash = "#shops/" + createdStall.id;
    sandbox.renderRoute();
    const snapBeforeMerge = (await api.listSnapshots()).length;
    dom.element("shop-meta-section").descendants().find(el => el.textContent === "合并到其他店").click();
    dom.element("merge-target").value = String(stall.id);
    dom.element("merge-target").dispatch("change");
    assert.match(dom.element("merge-preview").text(), /菜品冲突 1 道/);
    dom.element("confirm-merge").click();
    await page.settle(25);
    assert.equal(dom.element("merge-dialog").open, false);
    assert.equal((await api.listSnapshots()).length, snapBeforeMerge + 1);
    assert.equal(sandbox.location.hash, "#shops/" + stall.id);
    state = await api.getState();
    assert.ok(!state.choices.some(c => c.id === createdStall.id));
    const survivingStall = state.choices.find(c => c.id === stall.id);
    assert.equal(survivingStall.dishes.find(d => d.name === "原汤粉").rating, "neutral", "合并冲突应保留目标评价");
    assert.equal(state.history.find(h => h.note === "拆分测试").shopId, stall.id);
    assert.equal(state.history.find(h => h.note === "拆分测试").spotNameSnapshot, "一楼牛肉粉档");
    assert.deepEqual(plain(await api.validateStateIntegrity()), { valid: true, issues: [] });

    // 验证 v5 导出往返完整且 schemaVersion 仍为 5。
    const exported = JSON.parse(await (await api.fetchExport()).blob.text());
    assert.equal(exported.schemaVersion, 5);
}

async function checkPhase3CEndToEnd() {
    const { order } = readScriptOrder();
    const page = createPage();
    await page.load(order);
    await page.settle(20);
    const { sandbox, dom } = page;
    const api = sandbox.AppApi;

    const a = (await api.addChoice("连锁面馆（甲区）")).choice;
    const b = (await api.addChoice("连锁面馆（乙区）")).choice;
    const c = (await api.addChoice("独立小馆")).choice;
    await api.updateShopMeta(a.id, { kind: "shop", brand: "测试面馆" });
    await api.updateShopMeta(b.id, { kind: "shop", brand: "测试面馆" });
    await api.updateShopMeta(c.id, { kind: "convenience", brand: null });
    await api.addChoiceLocation(a.id, "甲区");
    await api.addChoiceLocation(b.id, "乙区");
    await api.addChoiceLocation(c.id, "甲区");
    await api.addChoiceTag(a.id, "面食");
    await api.addChoiceTag(b.id, "面食");
    await api.addChoiceTag(c.id, "夜宵");
    await sandbox.refreshState();

    // 品牌搜素与筛选。
    dom.element("food-search-input").value = "测试面馆";
    sandbox.renderFoodSearchResults();
    assert.match(dom.element("food-search-results").text(), /品牌 测试面馆/);

    dom.element("filter-location").value = "甲区";
    dom.element("filter-location").dispatch("change");
    assert.equal(dom.element("display-food-choice").children.length, 2);

    dom.element("filter-brand").value = "测试面馆";
    dom.element("filter-brand").dispatch("change");
    assert.equal(dom.element("display-food-choice").children.length, 1);
    assert.match(dom.element("display-food-choice").text(), /连锁面馆（甲区）/);

    // 清除筛选后按品牌合并。
    dom.element("clear-shop-facets").click();
    dom.element("filter-tag").value = "面食";
    dom.element("filter-tag").dispatch("change");
    dom.element("group-by-brand").checked = true;
    dom.element("group-by-brand").dispatch("change");
    assert.equal(dom.element("display-food-choice").children.length, 1);
    assert.match(dom.element("display-food-choice").text(), /2 家分店/);

    // 新增店铺会清理不匹配的筛选，确保立即可见。
    dom.element("user-food-choice").value = "新增饺子店";
    dom.element("add-food-choice-btn").click();
    await page.settle(20);
    assert.equal(dom.element("filter-tag").value, "");

    // 首页随机筛选与按品牌去重。
    dom.element("random-tag").value = "面食";
    dom.element("random-tag").dispatch("change");
    assert.match(dom.element("recommendations").textContent, /按品牌去重 1 组/);
    sandbox.generateRandomFood();
    assert.ok([a.id, b.id].includes(sandbox.state.pendingShopId));

    // v5 导出版本不变。
    const exported = JSON.parse(await (await api.fetchExport()).blob.text());
    assert.equal(exported.schemaVersion, 5);
}

async function main() {
    requireDist();

    await test("1. 按 index.html 的顺序装载后，各层全局对象接线正确、AppApi 契约完整", checkModuleWiring);
    await test("2. pwa-text.js 覆盖生效：失败文案不含桌面版说法", checkPwaTextOverride);
    await test("3. 首次启动播种并渲染默认候选项", checkFirstRunRenders);
    await test("店铺列表、详情、搜索、推荐与改名统计", checkShopDetails);
    await test("店名同步可取消，合并拆分按选择更新同名快照", checkRenameHistory);
    await test("用餐选择器、无菜品直记、首页确认与编辑历史保留店铺关联", checkMealPickerAndHistoryFlows);
    await test("4. 完整业务流（增删改查）走真实 AppApi + IndexedDB", checkBusinessFlow);
    await test("5. 业务错误消息原样透出，不被包装成通用错误", checkErrorMessagesSurface);
    await test("6. 导出 / 预览 / 合并导入闭环，且重复导入幂等", checkExportImportRoundTrip);
    await test("7. 覆盖导入的 summary.snapshot 是字符串", checkReplaceImportSnapshotIsString);
    await test("8. 关掉页面再打开，数据还在且不会重新播种", checkPersistenceAcrossReopen);
    await test("9. 没有 serviceWorker 时 bootstrap.js 不炸、应用照常可用", checkBootstrapWithoutServiceWorker);
    await test("10. 有 persist() 时申请持久化存储一次", checkPersistRequestedWhenAvailable);
    await test("11. persist() 被拒绝时页面照常可用", checkPersistRejectionDoesNotBreakPage);
    await test("12. 没有 persist() 时页面照常可用（明文 HTTP 的情形）", checkPersistMissingDoesNotBreakPage);
    await test("13. 产物脚本顺序满足模块依赖，且不含 api.js / SQLite", checkScriptOrderMatchesDependencies);
    await test("14. persist() 返回 false 不阻断启动", checkPersistFalseDoesNotBreakPage);
    await test("15. persist() 同步抛错不阻断启动", checkPersistSynchronousThrowDoesNotBreakPage);
    await test("16. 非安全上下文跳过 persist() 且页面可用", checkPersistSkippedInInsecureContext);
    await test("17. Phase 2 长期契约 API 经 AppApi 接线与错误透出正常", checkPhase2ApiContract);
    await test("18. Phase 3B 门店/档口管理、归档恢复、四档评价与合并拆分端到端流程", checkPhase3BEndToEnd);
    await test("19. Phase 3C 多维筛选、品牌搜索分组与按品牌去重随机选店", checkPhase3CEndToEnd);

    console.log("");
    if (failures.length) {
        console.log(failures.length + " 项失败，共 " + checks + " 项通过");
        process.exitCode = 1;
    } else {
        console.log("ok   - PWA 端到端接线测试全部通过（" + checks + " 项）");
    }
}

main().catch(function(error) {
    console.error("测试自身崩溃：" + (error && error.stack ? error.stack : error));
    process.exitCode = 1;
});
