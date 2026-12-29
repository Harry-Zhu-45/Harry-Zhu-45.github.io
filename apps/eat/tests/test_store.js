#!/usr/bin/env node
"use strict";

/*
 * pwa/store.js 的单元测试：业务状态的纯函数层。
 *
 * 为什么要单独测这一层（而不是只测 database.js）：database.js 的每个操作
 * 都开一个事务，出问题时很难说清是"规则算错了"还是"事务没提交"。
 * store.js 全是同步纯函数，能直接摆出状态、调一次、断言结果——
 * 「覆盖导入之后 position 有没有重排」「合并导入两次会不会翻倍」这类问题
 * 在这里一眼就能看清。
 *
 * 数据全部是合成的，不碰任何真实文件。
 */

process.env.TZ = "Asia/Shanghai";

const assert = require("node:assert/strict");
const path = require("node:path");

const AppStore = require(path.join(__dirname, "..", "pwa", "store.js"));
const AppValidation = require(path.join(__dirname, "..", "pwa", "validation.js"));

let checks = 0;
const failures = [];

function test(name, body) {
    try {
        body();
        checks += 1;
        console.log("ok   - " + name);
    } catch (error) {
        failures.push({ name: name, error: error });
        console.log("FAIL - " + name);
        console.log("       " + (error && error.message));
    }
}

function throwsWith(kind, message, body) {
    let thrown = null;
    try {
        body();
    } catch (error) {
        thrown = error;
    }
    assert.ok(thrown, "期望抛出 " + kind.name + "，但没有抛");
    assert.ok(
        thrown instanceof kind,
        "期望 " + kind.name + "，实际是 " + thrown.name + "：" + thrown.message
    );
    if (message !== undefined) {
        assert.strictEqual(thrown.message, message);
    }
}

// 固定业务测试数据，避免业务规则测试依赖产品默认可选项。
const TEST_CHOICES = [
    "Yam and egg", "Jollof rice", "Bread and egg", "Cereal",
    "Indomie", "Beans", "Efo riro", "Ofada rice and stew"
];
function seededState() {
    const state = AppStore.createEmptyState();
    TEST_CHOICES.forEach(function(name) { AppStore.addChoice(state, name); });
    state.meta.initialized = true;
    return state;
}

function timestampDaysAgo(days) {
    return new Date(Date.now() - days * 86400000).toISOString();
}

// --------------------------------------------------------------------------
// 初始化
// --------------------------------------------------------------------------

test("initializeIfNeeded 只在第一次播种默认候选项", function() {
    const state = AppStore.createEmptyState();
    const first = AppStore.initializeIfNeeded(state);
    assert.strictEqual(first.seeded, AppValidation.DEFAULT_CHOICES.length);
    assert.strictEqual(state.choices.length, AppValidation.DEFAULT_CHOICES.length);
    // 位置从 0 开始连续，渲染顺序才是稳定的。
    assert.deepStrictEqual(state.choices.map(function(choice) { return choice.position; }),
        AppValidation.DEFAULT_CHOICES.map(function(_, index) { return index; }));

    const {shops} = AppStore.buildExport(state);
    const idByName = new Map(shops.map(shop => [shop.name, shop.id]));
    const defaultNameById = new Map(AppValidation.DEFAULT_CHOICE_DATA.map(item => [item.id, item.name]));
    assert.deepStrictEqual(
        shops.map(({name, kind, parentId, brand, aliases, locations, tags}) => ({
            name, kind, parentName: parentId === null ? null : shops.find(s => s.id === parentId).name,
            brand, aliases, locations, tags
        })),
        AppValidation.DEFAULT_CHOICE_DATA.map(({name, kind, parentId, brand, aliases, locations, tags}) => ({
            name, kind, parentName: parentId === null ? null : defaultNameById.get(parentId),
            brand, aliases, locations, tags
        }))
    );
    assert.deepStrictEqual(AppStore.validateStateIntegrity(state), { valid: true, issues: [] });
    assert.ok(idByName.has("珈园食堂") && idByName.has("星湖园食堂") && idByName.has("信部食堂"));
    for (const [name, location] of [["梅园食堂", "梅园"], ["桂园食堂", "桂园"]]) {
        const canteens = shops.filter(shop => shop.name === name);
        assert.deepStrictEqual(
            canteens.map(({locations, tags, dishes}) => ({locations, tags, dishes})),
            [{locations: [location], tags: [], dishes: []}]
        );
    }
    assert.deepStrictEqual(state.history, []);

    const second = AppStore.initializeIfNeeded(state);
    assert.strictEqual(second.seeded, 0);
    assert.strictEqual(state.choices.length, AppValidation.DEFAULT_CHOICES.length);
});

test("候选项被删光之后不会再重新播种", function() {
    const state = seededState();
    state.choices.slice().forEach(function(choice) {
        AppStore.deleteChoice(state, choice.id);
    });
    assert.strictEqual(state.choices.length, 0);

    // 判据必须是 initialized 标记，不能是"列表为空"：用户删光候选项
    // 是合法状态，重新种一遍等于把删除操作撤销了。
    const outcome = AppStore.initializeIfNeeded(state);
    assert.strictEqual(outcome.seeded, 0);
    assert.strictEqual(state.choices.length, 0);
});

// --------------------------------------------------------------------------
// 候选项
// --------------------------------------------------------------------------

test("addChoice 规范化名字并按 casefold 去重", function() {
    const state = seededState();
    const added = AppStore.addChoice(state, "  肯德基  ");
    assert.strictEqual(added.choice.name, "肯德基");
    assert.strictEqual(added.choice.position, 8, "新候选项排在最后");

    // 大小写、全角、零宽字符都不能绕过去重。
    ["肯德基", "  肯德基", "肯德基\u200b"].forEach(function(variant) {
        throwsWith(AppStore.ConflictError, "不能添加重复的食物", function() {
            AppStore.addChoice(state, variant);
        });
    });
});

test("addChoice 用 casefold 而不是 toLowerCase 判定重复", function() {
    const state = AppStore.createEmptyState();
    AppStore.addChoice(state, "Straße");
    // toLowerCase 下 "STRASSE" 不等于 "straße"，会变成第二个候选项；
    // casefold 下两者相同，必须拒绝。
    throwsWith(AppStore.ConflictError, "不能添加重复的食物", function() {
        AppStore.addChoice(state, "STRASSE");
    });
    assert.strictEqual(state.choices.length, 1);
});

test("deleteChoice 删掉候选项和它的别名标签，但不动历史", function() {
    const state = seededState();
    const choice = AppStore.addChoice(state, "肯德基").choice;
    AppStore.addChoiceMeta(state, "aliases", choice.id, "KFC");
    AppStore.addChoiceMeta(state, "tags", choice.id, "快餐");
    AppStore.addHistory(state, "肯德基");
    assert.strictEqual(state.history.length, 1);

    AppStore.deleteChoice(state, choice.id);
    assert.strictEqual(AppStore.findChoice(state, choice.id), null);
    assert.strictEqual(state.choices.length, 8);
    // 吃过什么是发生过的事，不该因为改候选列表而消失。
    assert.strictEqual(state.history.length, 1);
    assert.strictEqual(state.history[0].food, "肯德基");
});

test("deleteChoice 对不存在的 id 抛 NotFoundError", function() {
    const state = seededState();
    throwsWith(AppStore.NotFoundError, "候选项不存在", function() {
        AppStore.deleteChoice(state, 99999);
    });
});

test("候选项 id 不会因为删除后重加而重复", function() {
    const state = seededState();
    const first = AppStore.addChoice(state, "临时").choice;
    AppStore.deleteChoice(state, first.id);
    const second = AppStore.addChoice(state, "另一个").choice;
    // 计数器只前进不后退：复用旧 id 会让别名挂到错的候选项上。
    assert.notStrictEqual(second.id, first.id);
    assert.ok(second.id > first.id);
});

// --------------------------------------------------------------------------
// 别名 / 标签
// --------------------------------------------------------------------------

test("addChoiceMeta 返回的形状和 server.py 一致", function() {
    const state = seededState();
    const choice = state.choices[0];
    const aliasResult = AppStore.addChoiceMeta(state, "aliases", choice.id, "KFC");
    assert.deepStrictEqual(aliasResult, { alias: { id: 1, alias: "KFC" } });
    const tagResult = AppStore.addChoiceMeta(state, "tags", choice.id, "快餐");
    assert.deepStrictEqual(tagResult, { tag: { id: 1, tag: "快餐" } });
    const locationResult = AppStore.addChoiceMeta(state, "locations", choice.id, "梅园");
    assert.deepStrictEqual(locationResult, { location: { id: 1, location: "梅园" } });
});

test("addChoiceMeta 的地点使用独立 ID 并能单独删除", function() {
    const state = seededState();
    const choice = state.choices[0];
    AppStore.addChoiceMeta(state, "aliases", choice.id, "KFC");
    AppStore.addChoiceMeta(state, "tags", choice.id, "快餐");
    const location = AppStore.addChoiceMeta(state, "locations", choice.id, "梅园");
    assert.deepStrictEqual(location, { location: { id: 1, location: "梅园" } });
    const second = AppStore.addChoiceMeta(state, "locations", choice.id, "桂园");
    assert.deepStrictEqual(second, { location: { id: 2, location: "桂园" } });
    assert.strictEqual(state.meta.nextLocationId, 3, "地点计数器独立推进");
    assert.strictEqual(state.meta.nextAliasId, 2, "别名计数器不受地点影响");
    assert.strictEqual(state.meta.nextTagId, 2, "标签计数器不受地点影响");

    throwsWith(AppStore.ConflictError, "该候选项已有这个地点", function() {
        AppStore.addChoiceMeta(state, "locations", choice.id, "梅园\u200b");
    });
    assert.deepStrictEqual(choice.locations, [
        { id: 1, location: "梅园" },
        { id: 2, location: "桂园" }
    ]);
    assert.deepStrictEqual(AppStore.deleteChoiceMeta(state, "locations", choice.id, 1), { deleted: true });
    assert.deepStrictEqual(choice.locations, [{ id: 2, location: "桂园" }]);
    assert.strictEqual(choice.aliases.length, 1, "删除地点不能连带删除别名");
    assert.strictEqual(choice.tags.length, 1, "删除地点不能连带删除标签");
    throwsWith(AppStore.NotFoundError, "地点不存在", function() {
        AppStore.deleteChoiceMeta(state, "locations", choice.id, 1);
    });
});

test("addChoiceMeta 和食物名走同一套规范化", function() {
    const state = seededState();
    const choice = state.choices[0];
    AppStore.addChoiceMeta(state, "aliases", choice.id, "  KFC  ");
    // 零宽字符绕不过去重：否则同一个别名能挂两遍。
    throwsWith(AppStore.ConflictError, "该候选项已有这个别名", function() {
        AppStore.addChoiceMeta(state, "aliases", choice.id, "KFC\u200b");
    });
    throwsWith(AppStore.ConflictError, "该候选项已有这个别名", function() {
        AppStore.addChoiceMeta(state, "aliases", choice.id, "kfc");
    });
});

test("addChoiceMeta 的上限是每个候选项每种 20 个", function() {
    const state = seededState();
    const choice = state.choices[0];
    for (let index = 0; index < AppValidation.MAX_CHOICE_META_ITEMS; index += 1) {
        AppStore.addChoiceMeta(state, "aliases", choice.id, "别名" + index);
    }
    throwsWith(AppStore.ConflictError, "每个候选项最多 20 个别名", function() {
        AppStore.addChoiceMeta(state, "aliases", choice.id, "别名多一个");
    });
    // 标签是另一个配额，不该被别名占用。
    AppStore.addChoiceMeta(state, "tags", choice.id, "标签");
    assert.strictEqual(choice.tags.length, 1);
});

test("deleteChoiceMeta 删条目不删候选项", function() {
    const state = seededState();
    const choice = state.choices[0];
    const added = AppStore.addChoiceMeta(state, "aliases", choice.id, "KFC");
    assert.deepStrictEqual(AppStore.deleteChoiceMeta(state, "aliases", choice.id, added.alias.id),
        { deleted: true });
    assert.strictEqual(choice.aliases.length, 0);
    throwsWith(AppStore.NotFoundError, "别名不存在", function() {
        AppStore.deleteChoiceMeta(state, "aliases", choice.id, added.alias.id);
    });
});

test("别名只能在它所属的候选项上删除", function() {
    const state = seededState();
    const [first, second] = state.choices;
    const added = AppStore.addChoiceMeta(state, "aliases", first.id, "KFC");
    // 在另一个候选项上删同一个 id 必须报"不存在"，不能把别人的条目删掉。
    throwsWith(AppStore.NotFoundError, "别名不存在", function() {
        AppStore.deleteChoiceMeta(state, "aliases", second.id, added.alias.id);
    });
    assert.strictEqual(first.aliases.length, 1);
});

// --------------------------------------------------------------------------
// 和 database.py 的校验顺序 / id 强转
// --------------------------------------------------------------------------

test("addChoiceMeta 先校验食物名再查候选项（和 database.py 同序）", function() {
    // database.py 的 _add_choice_meta 顺序是：强转 id -> normalize_food -> 查候选项。
    // 反过来的话，"候选项不存在 + 值是空的"会报"候选项不存在"，
    // 而电脑版报"食物名称不能为空"。
    const state = seededState();
    throwsWith(AppValidation.ValidationError, "食物名称不能为空", function() {
        AppStore.addChoiceMeta(state, "aliases", 99999, "");
    });
    // 值合法时，才轮到"候选项不存在"。
    throwsWith(AppStore.NotFoundError, "候选项不存在", function() {
        AppStore.addChoiceMeta(state, "aliases", 99999, "KFC");
    });
});

test("deleteChoiceMeta 在候选项不存在时报「别名不存在」", function() {
    // database.py 的 _delete_choice_meta 只按 (id, choice_id) 删，
    // **不**先查候选项存不存在，所以两种情况都是"别名不存在"。
    const state = seededState();
    throwsWith(AppStore.NotFoundError, "别名不存在", function() {
        AppStore.deleteChoiceMeta(state, "aliases", 99999, 1);
    });
    throwsWith(AppStore.NotFoundError, "标签不存在", function() {
        AppStore.deleteChoiceMeta(state, "tags", 99999, 1);
    });
    throwsWith(AppStore.NotFoundError, "地点不存在", function() {
        AppStore.deleteChoiceMeta(state, "locations", 99999, 1);
    });
});

test("id 只能按十进制整数解析，不能像 Number() 那样乱转", function() {
    // 这是审查时抓到的真实缺陷：`Number("0x10")` 是 16，于是"删 id 0x10"
    // 会真的删掉 id 16 那条记录——不是报错文案不同，而是**静默操作到另一行**。
    // 电脑版的 int("0x10") 直接抛"条目 ID 无效"。
    const state = seededState();
    const choice = state.choices[0];
    const alias = AppStore.addChoiceMeta(state, "aliases", choice.id, "KFC").alias;

    // 十六进制、"3.0"、空串、null 一律拒绝。
    throwsWith(AppValidation.ValidationError, "条目 ID 无效", function() {
        AppStore.deleteChoiceMeta(state, "aliases", choice.id, "0x10");
    });
    ["3.0", "", "  ", null, undefined, true, {}, []].forEach(function(bad) {
        throwsWith(AppValidation.ValidationError, "条目 ID 无效", function() {
            AppStore.deleteChoiceMeta(state, "aliases", choice.id, bad);
        });
    });
    // 别名必须原样还在。
    assert.strictEqual(choice.aliases.length, 1);
    assert.strictEqual(choice.aliases[0].id, alias.id);

    // 候选项 id 同理。
    ["0x10", "", "3.0", null, true].forEach(function(bad) {
        throwsWith(AppValidation.ValidationError, "候选项 ID 无效", function() {
            AppStore.deleteChoice(state, bad);
        });
    });
    assert.strictEqual(state.choices.length, 8, "拒绝之后候选项一个都不能少");

    // 正常的十进制写法（数字、带空白的字符串、带正号）仍然接受。
    assert.deepStrictEqual(AppStore.deleteChoiceMeta(state, "aliases", choice.id, String(alias.id)),
        { deleted: true });
    const added = AppStore.addChoiceMeta(state, "aliases", choice.id, "KFC").alias;
    assert.deepStrictEqual(
        AppStore.deleteChoiceMeta(state, "aliases", String(choice.id), " " + added.id + " "),
        { deleted: true }
    );
});

test("导入过数据之后不会再播种默认候选项", function() {
    // 对着 database.py 的 apply_import：它会把 browser_v1_migrated 置成 true，
    // 之后 migrate_browser_data 不再播种。不置位的话，"先导入、再 initialize"
    // 会把默认候选项追加到用户刚导入的数据后面。
    const state = AppStore.createEmptyState();
    assert.strictEqual(state.meta.initialized, false);
    AppStore.applyImport(state, {
        app: "what-should-we-eat",
        schemaVersion: 2,
        choices: [{ name: "Zed", aliases: [], tags: [] }],
        history: []
    }, "merge");
    assert.strictEqual(state.meta.initialized, true, "导入之后要标记成已初始化");
    const outcome = AppStore.initializeIfNeeded(state);
    assert.strictEqual(outcome.seeded, 0);
    assert.strictEqual(state.choices.length, 1, "只剩导入进来的那一条");
});

// --------------------------------------------------------------------------
// 历史记录
// --------------------------------------------------------------------------

test("addHistory 记的是现在，并且立刻可编辑可删除", function() {
    const state = seededState();
    const added = AppStore.addHistory(state, "  肯德基  ");
    assert.strictEqual(added.record.food, "肯德基");
    assert.match(added.record.id, /^[0-9a-f]{32}$/);
    assert.strictEqual(added.record.editable, true);
    assert.strictEqual(added.record.deletable, true);
    // 时间戳是毫秒精度 + Z，和 Python 的 utc_now() 同一种口径。
    assert.match(added.record.selectedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
});

test("updateHistory 和 deleteHistory 支持任意历史日期（已取消 5 天编辑锁）", function() {
    const state = seededState();
    const record = AppStore.addHistory(state, "肯德基").record;
    const newTime = timestampDaysAgo(2);
    const updated = AppStore.updateHistory(state, record.id, "麦当劳", newTime);
    assert.strictEqual(updated.record.food, "麦当劳");
    assert.strictEqual(updated.record.selectedAt, newTime);

    // 30 天前的记录同样可以改食物、把时间改到更早，也可以直接删除。
    state.history.push({ id: "old", food: "很久以前", selectedAt: timestampDaysAgo(30), seq: 999 });
    const olderTime = timestampDaysAgo(45);
    const updatedOld = AppStore.updateHistory(state, "old", "改了", olderTime);
    assert.strictEqual(updatedOld.record.food, "改了");
    assert.strictEqual(updatedOld.record.selectedAt, olderTime);
    assert.strictEqual(updatedOld.record.editable, true);
    assert.strictEqual(updatedOld.record.deletable, true);
    assert.deepStrictEqual(AppStore.deleteHistory(state, "old"), { deleted: true });
    assert.strictEqual(state.history.length, 1, "旧记录应被删除");
});

test("updateHistory 拒绝未来时间，以及对损坏/未来时间戳记录的编辑", function() {
    const state = seededState();
    const record = AppStore.addHistory(state, "肯德基").record;
    const tomorrow = new Date(Date.now() + 86400000).toISOString();
    throwsWith(AppValidation.ValidationError, "选择时间不能晚于现在", function() {
        AppStore.updateHistory(state, record.id, "肯德基", tomorrow);
    });

    // 时间戳损坏或落在未来的记录不可编辑（但可删除），否则用户只能清空全部历史。
    state.history.push({ id: "broken", food: "坏了", selectedAt: "不是时间", seq: 998 });
    throwsWith(AppValidation.ValidationError,
        "时间损坏或落在未来的历史记录只能删除，不能编辑", function() {
            AppStore.updateHistory(state, "broken", "修好了", timestampDaysAgo(1));
        });
    assert.deepStrictEqual(AppStore.deleteHistory(state, "broken"), { deleted: true });

    state.history.push({ id: "future", food: "还没吃", selectedAt: tomorrow, seq: 997 });
    throwsWith(AppValidation.ValidationError,
        "时间损坏或落在未来的历史记录只能删除，不能编辑", function() {
            AppStore.updateHistory(state, "future", "改回来", timestampDaysAgo(1));
        });
    assert.deepStrictEqual(AppStore.deleteHistory(state, "future"), { deleted: true });
});

test("deleteHistory 对不存在的 id 抛 NotFoundError", function() {
    const state = seededState();
    throwsWith(AppStore.NotFoundError, "历史记录不存在", function() {
        AppStore.deleteHistory(state, "不存在");
    });
});

test("updateHistory 先校验食物名再查记录（和 database.py 同序）", function() {
    // 这条是审查时抓到的真实分叉：JS 原本先查记录，于是"id 不存在 + 食物名为空"
    // 报"历史记录不存在"，而电脑版报"食物名称不能为空"。
    // 同一个请求在两边的解释不同，且用户拿到的提示会把人引向错误的方向。
    const state = seededState();
    throwsWith(AppValidation.ValidationError, "食物名称不能为空", function() {
        AppStore.updateHistory(state, "不存在的 id", "", "2026-10-05T18:08:24.000Z");
    });
    // 食物名合法时，才轮到"记录不存在"。
    throwsWith(AppStore.NotFoundError, "历史记录不存在", function() {
        AppStore.updateHistory(state, "不存在的 id", "快餐", "2026-10-05T18:08:24.000Z");
    });
});

test("历史排序是 selectedAt 倒序，同一时间按插入顺序倒序", function() {
    const state = seededState();
    const base = "2026-10-05T12:00:00.000Z";
    // 直接造内部记录：这里要验的是排序，不是写入路径。
    state.history = [
        { id: "a", food: "A", selectedAt: base, seq: 1 },
        { id: "b", food: "B", selectedAt: base, seq: 2 },
        { id: "c", food: "C", selectedAt: "2026-10-05T13:00:00.000Z", seq: 3 },
        { id: "d", food: "D", selectedAt: "2026-10-05T11:00:00.000Z", seq: 4 }
    ];
    const ordered = state.history.slice().sort(AppStore.compareHistory).map(function(record) {
        return record.id;
    });
    // 对应 SQLite 的 ORDER BY selected_at DESC, rowid DESC：
    // 时间相同的两条里，后插入的（seq 大）排在前面。
    assert.deepStrictEqual(ordered, ["c", "b", "a", "d"]);
});

test("clearHistory 只清历史，不动候选项", function() {
    const state = seededState();
    AppStore.addHistory(state, "肯德基");
    AppStore.addHistory(state, "麦当劳");
    assert.deepStrictEqual(AppStore.clearHistory(state), { cleared: true });
    assert.strictEqual(state.history.length, 0);
    assert.strictEqual(state.choices.length, 8);
});

test("addHistory 显式 shopId 即使菜名不同也关联到该店铺", function() {
    const state = seededState();
    const shop = AppStore.addChoice(state, "梅园食堂").choice;
    AppStore.saveDish(state, shop.id, null, { name: "测试拌面", rating: "good", comment: "好吃" });
    // 菜名和店名不同：按旧规则用菜名推断会得到 null，显式 shopId 必须优先。
    const added = AppStore.addHistory(state, "测试拌面", shop.id);
    assert.strictEqual(added.record.food, "测试拌面");
    assert.strictEqual(added.record.shopId, shop.id);
    assert.strictEqual(state.history[0].shopId, shop.id);
});

test("addHistory 显式 shopId 无效时拒绝且不写入", function() {
    const state = seededState();
    const before = JSON.stringify(state);
    throwsWith(AppStore.NotFoundError, "候选项不存在", function() {
        AppStore.addHistory(state, "测试拌面", 9999);
    });
    throwsWith(AppValidation.ValidationError, "候选项 ID 无效", function() {
        AppStore.addHistory(state, "测试拌面", "not-an-id");
    });
    assert.strictEqual(state.history.length, 0);
    assert.strictEqual(JSON.stringify(state), before, "拒绝之后必须连修订号都不动");
});

test("updateHistory 显式 shopId 保留或更换店铺关联", function() {
    const state = seededState();
    const shopA = AppStore.addChoice(state, "梅园食堂").choice;
    const shopB = AppStore.addChoice(state, "桂园食堂").choice;
    const record = AppStore.addHistory(state, "测试拌面", shopA.id).record;
    const newTime = timestampDaysAgo(1);

    // 改菜名时显式传入原 shopId：不能因为菜名变了就失去店铺关联。
    const renamed = AppStore.updateHistory(state, record.id, "炸酱面", newTime, shopA.id);
    assert.strictEqual(renamed.record.food, "炸酱面");
    assert.strictEqual(renamed.record.shopId, shopA.id);

    // 显式传入另一个 shopId：有意换店，应更新关联。
    const moved = AppStore.updateHistory(state, record.id, "炸酱面", newTime, shopB.id);
    assert.strictEqual(moved.record.shopId, shopB.id);
    assert.strictEqual(state.history[0].shopId, shopB.id);

    const before = JSON.stringify(state);
    throwsWith(AppStore.NotFoundError, "候选项不存在", function() {
        AppStore.updateHistory(state, record.id, "不该保存", newTime, 9999);
    });
    assert.strictEqual(JSON.stringify(state), before, "无效 shopId 不能让编辑只写一半");
});

test("updateHistory 不带 shopId 时保留按菜名推断的旧行为", function() {
    const state = seededState();
    const jollof = state.choices.find(function(choice) { return choice.name === "Jollof rice"; });
    const cereal = state.choices.find(function(choice) { return choice.name === "Cereal"; });
    const record = AppStore.addHistory(state, "Jollof rice", jollof.id).record;
    const newTime = timestampDaysAgo(1);

    // 不传 shopId 且菜名改成另一家店名：按新菜名关联到对应店铺。
    const inferred = AppStore.updateHistory(state, record.id, "Cereal", newTime);
    assert.strictEqual(inferred.record.shopId, cereal.id);
    // 不传 shopId 且菜名对不上任何店：按旧规则清空关联。
    const unmatched = AppStore.updateHistory(state, record.id, "没有这家店", newTime);
    assert.strictEqual(unmatched.record.shopId, null);
});

test("buildExport/applyImport 往返保留与菜名不同的显式店铺关联", function() {
    const state = seededState();
    const shop = AppStore.addChoice(state, "梅园食堂").choice;
    AppStore.saveDish(state, shop.id, null, { name: "测试拌面", rating: "good", comment: "好吃" });
    const record = AppStore.addHistory(state, "测试拌面", shop.id).record;

    const payload = AppStore.buildExport(state);
    const exportedRow = payload.history.find(function(row) { return row.id === record.id; });
    assert.strictEqual(exportedRow.shopId, shop.id);
    assert.strictEqual(exportedRow.spotNameSnapshot, "梅园食堂");
    assert.deepStrictEqual(exportedRow.items.map(function(item) { return item.name; }), ["测试拌面"]);

    const restored = AppStore.createEmptyState();
    AppStore.applyImport(restored, payload, "replace");
    const importedRow = restored.history.find(function(row) { return row.id === record.id; });
    assert.strictEqual(importedRow.shopId, shop.id, "导入后显式关联不能丢失");
    assert.strictEqual(importedRow.food, "测试拌面");
});

// --------------------------------------------------------------------------
// 快照
// --------------------------------------------------------------------------

test("buildSnapshot 是深拷贝，之后改状态不会污染快照", function() {
    const state = seededState();
    AppStore.addChoiceMeta(state, "aliases", state.choices[0].id, "KFC");
    const snapshot = AppStore.buildSnapshot(state, "2026-10-05T00:00:00.000Z");
    assert.strictEqual(snapshot.createdAt, "2026-10-05T00:00:00.000Z");
    assert.strictEqual(snapshot.schemaVersion, AppStore.SNAPSHOT_SCHEMA_VERSION);
    assert.strictEqual(snapshot.choices.length, 8);
    assert.strictEqual(snapshot.choices[0].aliases.length, 1);

    // 快照必须和后续修改脱钩，否则"备份"会跟着数据一起变。
    AppStore.addChoice(state, "新候选项");
    AppStore.clearHistory(state);
    assert.strictEqual(snapshot.choices.length, 8);
    assert.strictEqual(snapshot.choices[0].aliases.length, 1);
});

// --------------------------------------------------------------------------
// 导入
// --------------------------------------------------------------------------

function v2Payload(choices, history) {
    return {
        app: "what-should-we-eat",
        schemaVersion: 2,
        choices: choices || [],
        history: history || []
    };
}

test("applyImport merge 不覆盖已有历史，并按 id 跳过冲突", function() {
    const state = seededState();
    const existing = AppStore.addHistory(state, "肯德基").record;
    const payload = v2Payload(
        [{ name: "麦当劳", aliases: ["M"], tags: ["快餐"] }],
        [
            { id: existing.id, food: "肯德基", selectedAt: existing.selectedAt },
            { id: "new-id", food: "寿司", selectedAt: "2026-10-05T12:00:00.000Z" }
        ]
    );
    const outcome = AppStore.applyImport(state, payload, "merge");
    assert.strictEqual(outcome.summary.insertedChoiceCount, 1);
    assert.strictEqual(outcome.summary.insertedAliasCount, 1);
    assert.strictEqual(outcome.summary.insertedTagCount, 1);
    assert.strictEqual(outcome.summary.skippedConflictCount, 1, "同 id 的历史要跳过");
    assert.strictEqual(state.history.length, 2);
    assert.strictEqual(state.choices.length, 9);
});

test("applyImport merge 幂等：同一份备份导两次不会翻倍", function() {
    const state = seededState();
    const payload = v2Payload(
        [{ name: "麦当劳", aliases: ["M"], tags: [] }],
        [{ id: "h1", food: "寿司", selectedAt: "2026-10-05T12:00:00.000Z" }]
    );
    const first = AppStore.applyImport(state, payload, "merge");
    assert.strictEqual(first.summary.insertedChoiceCount, 1);
    assert.strictEqual(first.summary.insertedAliasCount, 1);

    const second = AppStore.applyImport(state, payload, "merge");
    assert.strictEqual(second.summary.insertedChoiceCount, 0, "候选项要复用而不是新建");
    assert.strictEqual(second.summary.insertedAliasCount, 0, "别名不能翻倍");
    assert.strictEqual(second.summary.skippedMetaCount, 1);
    assert.strictEqual(second.summary.skippedConflictCount, 1);
    assert.strictEqual(state.choices.length, 9);
    assert.strictEqual(state.history.length, 1);
});

test("applyImport merge 的别名合并到已有候选项上，而不是新建一个", function() {
    const state = seededState();
    const existing = state.choices.find(function(choice) {
        return choice.name === "Jollof rice";
    });
    const payload = v2Payload([
        { name: "jollof RICE", aliases: ["Jollof"], tags: [] }
    ], []);
    AppStore.applyImport(state, payload, "merge");
    // 复用之后别名必须挂在原来那个 id 上：挂到"新 id"等于挂给一个不存在的候选项。
    assert.strictEqual(existing.aliases.length, 1);
    assert.strictEqual(existing.aliases[0].alias, "Jollof");
    assert.strictEqual(state.choices.length, 8);
});

test("applyImport 统计新增地点、恢复地点与标签，并保留历史关联", function() {
    const state = seededState();
    const payload = {
        app: "what-should-we-eat",
        schemaVersion: 4,
        exportedAt: "2026-10-05T00:00:00.000Z",
        shops: [{
            id: 90, position: 12, name: "麦当劳",
            aliases: ["M"], locations: ["梅园", "桂园"], tags: ["快餐"], dishes: []
        }],
        history: [
            { id: "h1", shopId: 90, food: "麦当劳", selectedAt: "2026-10-05T12:00:00.000Z" }
        ]
    };
    const outcome = AppStore.applyImport(state, payload, "merge");
    assert.strictEqual(outcome.summary.insertedLocationCount, 2);
    assert.strictEqual(outcome.summary.insertedAliasCount, 1);
    assert.strictEqual(outcome.summary.insertedTagCount, 1);
    const shop = state.choices.find(function(choice) { return choice.name === "麦当劳"; });
    assert.deepStrictEqual(shop.aliases, [{ id: 1, alias: "M" }]);
    assert.deepStrictEqual(shop.locations, [
        { id: 1, location: "梅园" },
        { id: 2, location: "桂园" }
    ]);
    assert.deepStrictEqual(shop.tags, [{ id: 1, tag: "快餐" }]);
    assert.strictEqual(state.meta.nextLocationId, 3);
    const row = state.history.find(function(item) { return item.id === "h1"; });
    assert.strictEqual(row.shopId, shop.id);
    assert.strictEqual(row.food, "麦当劳");

    const again = AppStore.applyImport(state, payload, "merge");
    assert.strictEqual(again.summary.insertedLocationCount, 0, "重复导入不能新增地点");
    assert.strictEqual(shop.locations.length, 2, "地点不能翻倍");
});

test("applyImport 把 nextLocationId 顶到已有地点之后", function() {
    const state = seededState();
    state.meta.nextLocationId = 1;
    state.choices.push({
        id: 100, name: "手工导入", position: 99, dishes: [],
        aliases: [], locations: [{ id: 80, location: "梅园" }], tags: []
    });
    AppStore.applyImport(state, v2Payload([{ name: "新店", aliases: [], tags: [] }], []), "merge");
    assert.strictEqual(state.meta.nextLocationId, 81, "新增地点不能撞上已有地点 ID");
});

test("applyImport 对 v3 和 v4 备份都倒序分配 seq，保持同一时间的顺序与关联", function() {
    [3, 4].forEach(function(schemaVersion) {
        const state = AppStore.createEmptyState();
        const shop = schemaVersion === 4
            ? { id: 1, position: 0, name: "甲", aliases: [], locations: [], tags: [], dishes: [] }
            : { id: 1, position: 0, name: "甲", aliases: [], tags: [], dishes: [] };
        const payload = {
            app: "what-should-we-eat",
            schemaVersion: schemaVersion,
            exportedAt: "2026-10-05T00:00:00.000Z",
            shops: [shop],
            history: [
                { id: "h-newer", shopId: 1, food: "甲", selectedAt: "2026-10-05T12:00:00.000Z" },
                { id: "h-older", shopId: 1, food: "甲", selectedAt: "2026-10-05T12:00:00.000Z" }
            ]
        };
        AppStore.applyImport(state, payload, "replace");
        const ordered = state.history.slice().sort(AppStore.compareHistory);
        assert.deepStrictEqual(ordered.map(function(row) { return row.id; }), ["h-newer", "h-older"],
            "v" + schemaVersion + " 备份里同一时间的顺序必须保持");
        assert.ok(ordered.every(function(row) { return row.shopId === 1; }),
            "v" + schemaVersion + " 导入后历史仍关联到对应店铺");
    });
});

test("applyImport replace 整体替换并让 position 从 0 重排", function() {
    const state = seededState();
    AppStore.addHistory(state, "肯德基");
    const payload = v2Payload(
        [{ name: "甲", aliases: [], tags: [] }, { name: "乙", aliases: [], tags: [] }],
        [{ id: "h1", food: "丙", selectedAt: "2026-10-05T12:00:00.000Z" }]
    );
    const outcome = AppStore.applyImport(state, payload, "replace");
    assert.strictEqual(outcome.summary.insertedChoiceCount, 2);
    assert.strictEqual(state.choices.length, 2);
    assert.deepStrictEqual(state.choices.map(function(choice) { return choice.position; }), [0, 1]);
    assert.strictEqual(state.history.length, 1, "旧历史要被替换掉");
    assert.strictEqual(state.history[0].food, "丙");
});

test("覆盖导入之后新增候选项不会撞上导入进来的 id", function() {
    const state = seededState();
    const payload = v2Payload([{ name: "甲", aliases: [], tags: [] }], []);
    AppStore.applyImport(state, payload, "replace");
    const importedId = state.choices[0].id;
    const added = AppStore.addChoice(state, "新的").choice;
    assert.notStrictEqual(added.id, importedId);
});

test("空备份不能覆盖导入", function() {
    const state = seededState();
    AppStore.addHistory(state, "肯德基");
    // 这几乎总是"选错文件"，而不是本意要清空数据。
    throwsWith(AppValidation.ValidationError, "备份中没有数据，已阻止覆盖导入", function() {
        AppStore.applyImport(state, v2Payload([], []), "replace");
    });
    assert.strictEqual(state.choices.length, 8, "拒绝之后状态必须原样不动");
    assert.strictEqual(state.history.length, 1);
});

test("导入模式只接受 merge 和 replace", function() {
    const state = seededState();
    ["", "MERGE", "overwrite", null].forEach(function(mode) {
        throwsWith(AppValidation.ValidationError, "导入模式无效", function() {
            AppStore.applyImport(state, v2Payload([{ name: "甲" }], []), mode);
        });
    });
});

test("previewImport 只读，不改状态", function() {
    const state = seededState();
    AppStore.saveDish(state, state.choices[0].id, null, { name: "煎蛋", rating: "good", comment: "" });
    state.history.push(
        { id: "h1", shopId: state.choices[0].id, food: "Yam and egg", selectedAt: "2026-10-05T12:00:00.000Z", seq: 1 },
        { id: "h2", shopId: null, food: "面条", selectedAt: "2026-10-08T12:00:00.000Z", seq: 2 }
    );
    const before = JSON.stringify(state);
    const outcome = AppStore.previewImport(state, v2Payload(
        [{ name: "Jollof rice", aliases: [], tags: [] }, { name: "新食物", aliases: [], tags: [] }],
        [{ id: "h1", food: "寿司", selectedAt: "2026-10-05T12:00:00.000Z" }]
    ));
    assert.strictEqual(outcome.summary.existingChoiceCount, 1);
    assert.strictEqual(outcome.summary.historyIdConflictCount, 1);
    assert.strictEqual(outcome.summary.choiceCount, 2);
    assert.strictEqual(outcome.summary.backupExportedAt, null);
    assert.strictEqual(outcome.summary.localChoiceCount, state.choices.length);
    assert.strictEqual(outcome.summary.localHistoryCount, 2);
    assert.strictEqual(outcome.summary.localDishCount, 1);
    assert.strictEqual(outcome.summary.localLatestHistoryAt, "2026-10-08T12:00:00.000Z");
    assert.strictEqual(outcome.summary.replaceRemovedChoiceCount, state.choices.length - 1);
    assert.strictEqual(outcome.summary.replaceRemovedHistoryCount, 1);
    assert.strictEqual(outcome.summary.replaceNewerHistoryCount, 0);
    assert.strictEqual(JSON.stringify(state), before, "预览不能有副作用");
});

test("previewImport v4 统计覆盖损失与晚于导出时间的本机历史", function() {
    const state = AppStore.createEmptyState();
    const kept = AppStore.addChoice(state, "肯德基").choice;
    AppStore.saveDish(state, kept.id, null, { name: "香辣鸡腿堡", rating: "good", comment: "" });
    const removed = AppStore.addChoice(state, "新店").choice;
    AppStore.saveDish(state, removed.id, null, { name: "招牌面", rating: "good", comment: "" });
    state.history.push(
        { id: "kept-1", shopId: kept.id, food: "肯德基", selectedAt: "2026-12-24T10:00:00.000Z", seq: 1 },
        { id: "equal-1", shopId: kept.id, food: "肯德基", selectedAt: "2026-12-24T12:00:00.000Z", seq: 2 },
        { id: "older-1", shopId: kept.id, food: "肯德基", selectedAt: "2026-12-23T08:00:00.000Z", seq: 3 },
        { id: "newer-1", shopId: removed.id, food: "招牌面", selectedAt: "2026-12-24T12:00:00.001Z", seq: 4 },
        { id: "bad-ts", shopId: null, food: "坏时间", selectedAt: "not-a-date", seq: 5 }
    );
    const exportedAt = "2026-12-24T12:00:00.000Z";
    const before = JSON.stringify(state);
    const outcome = AppStore.previewImport(state, {
        app: "what-should-we-eat",
        schemaVersion: 4,
        exportedAt: exportedAt,
        shops: [{ id: 1, position: 0, name: "肯德基", dishes: [], aliases: [], locations: [], tags: [] }],
        history: [{ id: "kept-1", shopId: 1, food: "肯德基", selectedAt: "2026-12-24T10:00:00.000Z" }]
    });
    assert.strictEqual(outcome.summary.backupExportedAt, exportedAt);
    assert.strictEqual(outcome.summary.localChoiceCount, 2);
    assert.strictEqual(outcome.summary.localHistoryCount, 5);
    assert.strictEqual(outcome.summary.localDishCount, 2);
    assert.strictEqual(outcome.summary.localLatestHistoryAt, "2026-12-24T12:00:00.001Z");
    assert.strictEqual(outcome.summary.replaceRemovedChoiceCount, 1);
    assert.strictEqual(outcome.summary.replaceRemovedHistoryCount, 4);
    assert.strictEqual(outcome.summary.replaceNewerHistoryCount, 1);
    assert.strictEqual(JSON.stringify(state), before, "v4 预览不能修改状态");
});

test("previewImport 对不可解析的 exportedAt 返回 null 且不计较新记录", function() {
    const state = AppStore.createEmptyState();
    const shop = AppStore.addChoice(state, "肯德基").choice;
    state.history.push({ id: "h1", shopId: shop.id, food: "肯德基", selectedAt: "2026-12-25T12:00:00.000Z", seq: 1 });
    const outcome = AppStore.previewImport(state, {
        app: "what-should-we-eat",
        schemaVersion: 2,
        exportedAt: "invalid-timestamp",
        choices: [],
        history: []
    });
    assert.strictEqual(outcome.summary.backupExportedAt, null);
    assert.strictEqual(outcome.summary.replaceRemovedChoiceCount, 1);
    assert.strictEqual(outcome.summary.replaceRemovedHistoryCount, 1);
    assert.strictEqual(outcome.summary.replaceNewerHistoryCount, 0);
});

// --------------------------------------------------------------------------
// 导出与状态形状
// --------------------------------------------------------------------------

test("buildExport 输出能被自己导入", function() {
    const state = seededState();
    const choice = AppStore.addChoice(state, "肯德基").choice;
    AppStore.addChoiceMeta(state, "aliases", choice.id, "KFC");
    AppStore.addChoiceMeta(state, "locations", choice.id, "梅园");
    AppStore.addChoiceMeta(state, "tags", choice.id, "快餐");
    AppStore.addHistory(state, "肯德基");

    const payload = AppStore.buildExport(state);
    assert.strictEqual(payload.app, "what-should-we-eat");
    assert.strictEqual(payload.schemaVersion, 5);
    const kfc = payload.shops.find(function(entry) { return entry.name === "肯德基"; });
    assert.deepStrictEqual(kfc, {
        id: choice.id, position: state.choices.length - 1, name: "肯德基", kind: "shop",
        locations: ["梅园"], parentId: null, brand: null,
        aliases: ["KFC"], tags: ["快餐"], archived: false, dishes: []
    });
    assert.strictEqual(payload.history[0].spotNameSnapshot, "肯德基");
    assert.deepStrictEqual(payload.history[0].items, []);
    assert.strictEqual(payload.history[0].note, "");
    // 后端算出来的字段不能进备份，否则两边口径会分叉。
    assert.deepStrictEqual(Object.keys(payload.history[0]).sort(), ["id", "items", "note", "selectedAt", "shopId", "spotNameSnapshot"]);

    const roundTrip = AppValidation.prepareImport(payload);
    assert.strictEqual(roundTrip.summary.choiceCount, payload.shops.length);
    assert.strictEqual(roundTrip.summary.historyCount, payload.history.length);
    assert.strictEqual(roundTrip.summary.locationCount, 1);
    assert.strictEqual(roundTrip.summary.tagCount, 1);
    assert.strictEqual(roundTrip.summary.invalidCount, 0);
    const roundTripKfc = roundTrip.data.choices.find(function(entry) { return entry.name === "肯德基"; });
    assert.deepStrictEqual(roundTripKfc.locations, ["梅园"], "v4 往返保留地点");
    assert.deepStrictEqual(roundTripKfc.tags, ["快餐"], "v4 往返保留标签");
});

test("toApiState 的形状和 /api/state 一致", function() {
    const state = seededState();
    const choice = AppStore.addChoice(state, "肯德基").choice;
    AppStore.addChoiceMeta(state, "aliases", choice.id, "KFC");
    AppStore.addChoiceMeta(state, "locations", choice.id, "梅园");
    AppStore.addHistory(state, "肯德基");
    const apiState = AppStore.toApiState(state);

    assert.deepStrictEqual(Object.keys(apiState).sort(), ["choices", "history"]);
    const kfc = apiState.choices[apiState.choices.length - 1];
    assert.deepStrictEqual(Object.keys(kfc).sort(), [
        "aliases", "archived", "brand", "dishes", "id", "kind", "locations", "name", "parentId", "tags"
    ]);
    // aliases 是 {id, alias} 对象数组：index.js 的 metaValue() 读的是 item.alias。
    assert.deepStrictEqual(kfc.aliases, [{ id: 1, alias: "KFC" }]);
    // locations 是 {id, location} 对象数组，和 aliases/tags 平行。
    assert.deepStrictEqual(kfc.locations, [{ id: 1, location: "梅园" }]);
    // 历史带 editable/deletable 与派生兼容字段 food，以及 v5 快照字段。
    assert.deepStrictEqual(
        Object.keys(apiState.history[0]).sort(),
        ["deletable", "editable", "food", "id", "items", "note", "selectedAt", "shopId", "spotNameSnapshot"]
    );
});

test("toApiState 的候选项按 position 排序", function() {
    const state = seededState();
    // 打乱内部顺序：渲染顺序必须由 position 决定，而不是数组下标。
    state.choices.reverse();
    const names = AppStore.toApiState(state).choices.map(function(choice) { return choice.name; });
    assert.deepStrictEqual(names, TEST_CHOICES);
});

// --------------------------------------------------------------------------
// 从存储读回时的容错
// --------------------------------------------------------------------------

test("normalizeState 补齐缺字段的记录", function() {
    // 手改过的库、结构升级中途都可能留下缺字段的记录：
    // 这里补不齐，渲染层就会到处判 undefined。
    const state = AppStore.normalizeState({
        choices: [
            { id: 3, name: "有别名", position: 0, aliases: [{ id: 7, alias: "A" }] },
            { id: 4, name: "缺标签", position: 1 },
            { id: 5, name: "" },
            null
        ],
        history: [
            { id: "h1", food: "有", selectedAt: "2026-10-05T12:00:00.000Z" },
            { food: "缺 id" },
            null
        ]
    });
    assert.strictEqual(state.choices.length, 2, "空名字和 null 要被丢掉");
    assert.deepStrictEqual(state.choices[1].tags, [], "缺的 tags 补成空数组");
    assert.deepStrictEqual(state.choices[1].locations, [], "缺的 locations 补成空数组");
    // 缺 seq 的记录补 0：不能让它拿到 undefined 参与排序。
    assert.strictEqual(state.history.length, 1);
    assert.strictEqual(state.history[0].seq, 0);
    assert.strictEqual(state.meta.initialized, false);
});

test("normalizeState 把旧 choices 的 tags 中已知地点升级到 locations", function() {
    const state = AppStore.normalizeState({
        choices: [
            {
                id: 1, name: "旧格式", position: 0, aliases: [],
                tags: [
                    { id: 11, tag: "梅园" },
                    { id: 12, tag: "外卖" },
                    { id: 13, tag: "桂园" }
                ]
            },
            {
                id: 2, name: "新格式", position: 1, aliases: [],
                locations: [{ id: 20, location: "桂园" }],
                tags: [{ id: 21, tag: "梅园" }]
            }
        ],
        history: [{ id: "h1", food: "旧格式", selectedAt: "2026-10-05T12:00:00.000Z", seq: 1 }]
    });
    assert.deepStrictEqual(state.choices[0].locations, [
        { id: 11, location: "梅园" },
        { id: 13, location: "桂园" }
    ]);
    assert.deepStrictEqual(state.choices[0].tags, [{ id: 12, tag: "外卖" }]);
    // 已经有 locations 字段的记录不在升级时二次拆分。
    assert.deepStrictEqual(state.choices[1].locations, [{ id: 20, location: "桂园" }]);
    assert.deepStrictEqual(state.choices[1].tags, [{ id: 21, tag: "梅园" }]);
    assert.strictEqual(state.meta.nextLocationId, 21);
    assert.strictEqual(state.meta.nextTagId, 22);
    // 旧记录的缺失 shopId 仍按食物名关联到对应店铺。
    assert.strictEqual(state.history[0].shopId, 1);
});

test("normalizeState 把落后的计数器顶到实际数据之后", function() {
    const state = AppStore.normalizeState({
        choices: [{
            id: 50, name: "甲", position: 0,
            aliases: [{ id: 80, alias: "A" }],
            locations: [{ id: 85, location: "梅园" }],
            tags: []
        }],
        history: [{ id: "h1", food: "乙", selectedAt: "2026-10-05T12:00:00.000Z", seq: 90 }],
        // 计数器比实际数据小（比如库是从别处复制的）。
        meta: { nextChoiceId: 1, nextAliasId: 1, nextLocationId: 1, nextTagId: 1, nextSeq: 1 }
    });
    assert.ok(state.meta.nextChoiceId > 50, "否则新增候选项会撞上已有的 id");
    assert.ok(state.meta.nextAliasId > 80);
    assert.ok(state.meta.nextLocationId > 85, "否则新增地点会撞上已有的地点 id");
    assert.ok(state.meta.nextSeq > 90);
});

test("normalizeState 容忍完全空的输入", function() {
    [null, undefined, {}, "不是对象", 42].forEach(function(raw) {
        const state = AppStore.normalizeState(raw);
        assert.deepStrictEqual(state.choices, []);
        assert.deepStrictEqual(state.history, []);
        assert.strictEqual(state.meta.initialized, false);
    });
});

test("normalizeState 丢掉重复的别名但保留第一个", function() {
    const state = AppStore.normalizeState({
        choices: [{
            id: 1, name: "甲", position: 0,
            // 大小写不同但 casefold 后相同：重复的那条要丢掉。
            aliases: [{ id: 1, alias: "KFC" }, { id: 2, alias: "kfc" }],
            tags: []
        }]
    });
    assert.deepStrictEqual(state.choices[0].aliases, [{ id: 1, alias: "KFC" }]);
});

test("normalizeState 给缺 id 的别名一个不会冲突的负数 id", function() {
    const state = AppStore.normalizeState({
        choices: [{ id: 1, name: "甲", position: 0, aliases: ["没有 id"], tags: [] }]
    });
    const alias = state.choices[0].aliases[0];
    assert.strictEqual(alias.alias, "没有 id");
    assert.ok(alias.id < 0, "负数不可能和真实 id 冲突");
});

test("normalizeState 清洗损坏或重复的菜品记录", function() {
    const nonArray = AppStore.normalizeState({
        choices: [{ id: 1, name: "甲", position: 0, dishes: "bad", tags: [] }]
    });
    assert.deepStrictEqual(nonArray.choices[0].dishes, []);

    const cleaned = AppStore.normalizeState({
        choices: [{
            id: 2,
            name: "乙",
            position: 0,
            dishes: [
                null,
                "not-object",
                { id: 1, name: "", rating: "good", comment: "" },
                { id: 2, name: "坏评价", rating: "unknown", comment: "" },
                { name: "香辣鸡腿堡", rating: "good", comment: 123 },
                { id: 5, name: "香辣鸡腿堡", rating: "bad", comment: "重复" }
            ],
            tags: []
        }]
    });
    assert.strictEqual(cleaned.choices[0].dishes.length, 1);
    const dish = cleaned.choices[0].dishes[0];
    assert.strictEqual(dish.name, "香辣鸡腿堡");
    assert.strictEqual(dish.rating, "good");
    assert.strictEqual(dish.comment, "");
    assert.strictEqual(dish.archived, false);
    assert.ok(dish.id < 0, "缺 id 的菜品应分配负数占位 id");
});

test("v5 normalizeState 幂等且不猜测旧数据字段（验收 #1/#5）", function() {
    const raw = {
        choices: [
            { id: 1, name: "梅园食堂", position: 0, aliases: [], locations: [{ id: 1, location: "梅园" }], tags: [], dishes: [{ id: 1, name: "减脂餐", rating: "good", comment: "" }] },
            { id: 2, name: "自循环店", position: 1, parentId: 2, aliases: [], locations: [], tags: [], dishes: [] }
        ],
        history: [
            { id: "h1", shopId: 1, food: "减脂餐", selectedAt: "2026-10-15T09:18:15.101Z", seq: 1 },
            { id: "h2", shopId: 1, food: "旧菜名", selectedAt: "2026-10-14T10:00:32.213Z", seq: 2 }
        ]
    };
    const once = AppStore.normalizeState(raw);
    const twice = AppStore.normalizeState(JSON.parse(JSON.stringify(once)));
    assert.deepStrictEqual(twice, once, "重复执行 normalizeState 必须严格幂等");
    assert.strictEqual(once.choices[0].kind, "shop", "不根据名称猜测 canteen");
    assert.strictEqual(once.choices[1].parentId, null, "自引用 parentId 应清理为 null");
    assert.deepStrictEqual(once.history[0].items, [{ dishId: 1, name: "减脂餐" }]);
    assert.deepStrictEqual(once.history[1].items, [{ dishId: null, name: "旧菜名" }]);
});

test("v5 归档、改名、合并模拟下历史快照与外键保持正确（验收 #7）", function() {
    const state = AppStore.createEmptyState();
    const shop = AppStore.addChoice(state, "原店名").choice;
    AppStore.saveDish(state, shop.id, null, { name: "原菜名", rating: "good", comment: "" });
    const dishId = shop.dishes[0].id;
    const visit = AppStore.addHistory(state, "原菜名", shop.id).record;

    // 改店名与菜名后，历史外键指向不变，快照保留旧名称。
    AppStore.renameShop(state, shop.id, "新店名");
    AppStore.saveDish(state, shop.id, dishId, { name: "新菜名", rating: "neutral", comment: "改名后" });
    shop.archived = true;
    shop.dishes[0].archived = true;

    const storedVisit = state.history.find(h => h.id === visit.id);
    assert.strictEqual(storedVisit.shopId, shop.id);
    assert.strictEqual(storedVisit.spotNameSnapshot, "原店名");
    assert.deepStrictEqual(storedVisit.items, [{ dishId: dishId, name: "原菜名" }]);

    // 导出再导入应保留归档标记与历史快照。
    const exported = AppStore.buildExport(state, "2026-12-26T12:00:00.000Z");
    const target = AppStore.createEmptyState();
    AppStore.applyImport(target, exported, "replace");
    assert.deepStrictEqual(
        AppStore.buildExport(target, "2026-12-26T12:00:00.000Z"),
        exported
    );
    assert.strictEqual(target.choices[0].archived, true);
    assert.strictEqual(target.choices[0].dishes[0].archived, true);
});

test("多菜品逐项纠错保留备注，批量改名跳过手写名称和临时菜品", function() {
    const state = AppStore.createEmptyState();
    const shop = AppStore.addChoice(state, "面馆").choice;
    const dish = { name: "面", rating: "neutral", comment: "" };
    AppStore.saveDish(state, shop.id, null, dish);
    AppStore.addHistory(state, "面", shop.id);
    const row = state.history[0];
    const dishId = row.items[0].dishId;
    row.items.push({ dishId: null, name: "面" }, { dishId, name: "面" });
    row.note = "少盐";
    const names = {
        spotNameSnapshot: "老面馆",
        items: [{ dishId, name: "加辣面" }, ...row.items.slice(1)]
    };
    AppStore.updateHistory(state, row.id, "加辣面", row.selectedAt, shop.id, names);
    const before = structuredClone(row);
    assert.throws(() => AppStore.updateHistory(state, row.id, "面", row.selectedAt, shop.id, {
        ...names, items: [{ dishId, name: "面" }, { dishId: null, name: "" }, row.items[2]]
    }));
    assert.deepStrictEqual(row, before);
    const sync = { updateHistory: true };
    AppStore.renameShop(state, shop.id, "新面馆", sync);
    const result = AppStore.saveDish(state, shop.id, dishId, { ...dish, name: "汤面" }, sync);
    assert.strictEqual(result.updatedHistoryCount, 1);
    assert.strictEqual(row.note, "少盐");
    assert.strictEqual(row.food, "加辣面");
    assert.strictEqual(row.spotNameSnapshot, "老面馆");
    assert.deepStrictEqual(row.items.map(item => item.name), ["加辣面", "面", "汤面"]);
});

test("renameShop 返回规范化后的店铺对象", function() {
    const state = AppStore.createEmptyState();
    const created = AppStore.addChoice(state, "旧店").choice;
    const renamed = AppStore.renameShop(state, created.id, "  新店\u200b  ");
    assert.strictEqual(renamed.choice.id, created.id);
    assert.strictEqual(renamed.choice.name, "新店");
});

// --------------------------------------------------------------------------
// Phase 2: 引用完整性、归档、元数据编辑、合并与拆店
// --------------------------------------------------------------------------

test("Phase 2: deleteDish 断开历史 dishId 并保留菜品名称，导出通过 v5 校验", function() {
    const state = AppStore.createEmptyState();
    const shop = AppStore.addChoice(state, "测试餐馆").choice;
    const other = AppStore.addChoice(state, "邻家餐馆").choice;
    AppStore.saveDish(state, shop.id, null, { name: "宫保鸡丁", rating: "good", comment: "下饭" });
    AppStore.saveDish(state, other.id, null, { name: "番茄炒蛋", rating: "neutral", comment: "" });
    const dishId = shop.dishes[0].id;
    const otherDishId = other.dishes[0].id;

    const visit = AppStore.addHistory(state, "宫保鸡丁", shop.id).record;
    const otherVisit = AppStore.addHistory(state, "番茄炒蛋", other.id).record;

    assert.deepStrictEqual(AppStore.deleteDish(state, shop.id, dishId), { deleted: true });
    const storedVisit = state.history.find(h => h.id === visit.id);
    const storedOther = state.history.find(h => h.id === otherVisit.id);
    assert.strictEqual(storedVisit.shopId, shop.id);
    assert.deepStrictEqual(storedVisit.items, [{ dishId: null, name: "宫保鸡丁" }]);
    assert.deepStrictEqual(storedOther.items, [{ dishId: otherDishId, name: "番茄炒蛋" }]);
    assert.deepStrictEqual(AppStore.validateStateIntegrity(state), { valid: true, issues: [] });

    const exported = AppStore.buildExport(state, "2026-12-26T12:00:00.000Z");
    const prepared = AppValidation.prepareImport(exported);
    assert.deepStrictEqual(prepared.summary.migrationWarnings, []);
});

test("Phase 2: validateStateIntegrity 检测原始损坏且不修改输入", function() {
    const bad = {
        choices: [
            { id: 1, name: "甲店", position: 0, kind: "shop", parentId: 2, brand: null, archived: false, dishes: [
                { id: 10, name: "红烧肉", rating: "good", comment: "", archived: false }
            ], aliases: [], locations: [], tags: [] },
            { id: 2, name: "乙店", position: 1, kind: "bad_kind", parentId: 1, brand: "", archived: "yes", dishes: [
                { id: 20, name: "鱼香肉丝", rating: "bad", comment: "", archived: false }
            ], aliases: [], locations: [], tags: [] },
            { id: 3, name: "甲店", position: 2, kind: "shop", parentId: 3, brand: null, archived: false, dishes: [], aliases: [], locations: [], tags: [] },
            { id: 4, name: "丁店", position: 3, kind: "shop", parentId: 999, brand: null, archived: false, dishes: [], aliases: [], locations: [], tags: [] }
        ],
        history: [
            { id: "h1", shopId: 1, spotNameSnapshot: "甲店", items: [{ dishId: 20, name: "鱼香肉丝" }], note: "", food: "鱼香肉丝", selectedAt: "2026-12-26T00:00:00.000Z", seq: 1 },
            { id: "h2", shopId: null, spotNameSnapshot: "路边摊", items: [{ dishId: 10, name: "红烧肉" }], note: "", food: "红烧肉", selectedAt: "2026-12-26T00:00:00.000Z", seq: 2 },
            { id: "h3", shopId: 888, spotNameSnapshot: "消失店", items: [], note: "", food: "消失店", selectedAt: "2026-12-26T00:00:00.000Z", seq: 3 }
        ]
    };
    const snapshotBefore = JSON.stringify(bad);
    const result = AppStore.validateStateIntegrity(bad);
    assert.strictEqual(result.valid, false);
    assert.strictEqual(JSON.stringify(bad), snapshotBefore, "只读校验不能改写输入状态");
    const codes = new Set(result.issues.map(issue => issue.code));
    ["duplicate_spot_name", "invalid_spot_kind", "invalid_spot_brand", "invalid_spot_archived",
        "self_parent_id", "dangling_parent_id", "parent_cycle", "dangling_or_cross_shop_dish_id",
        "visit_dish_without_shop", "dangling_visit_shop_id"].forEach(code => {
        assert.ok(codes.has(code), "缺少完整性问题代码：" + code + "，实际：" + Array.from(codes).join(","));
    });
});

test("Phase 2: setChoiceArchived / setDishArchived / updateShopMeta 不改历史快照且防环", function() {
    const state = AppStore.createEmptyState();
    const a = AppStore.addChoice(state, "信息学部食堂").choice;
    const b = AppStore.addChoice(state, "二楼档口").choice;
    const c = AppStore.addChoice(state, "档口分窗").choice;
    AppStore.saveDish(state, b.id, null, { name: "小炒肉", rating: "good", comment: "锅气足" });
    const dishId = b.dishes[0].id;
    const visit = AppStore.addHistory(state, "小炒肉", b.id).record;

    AppStore.updateShopMeta(state, a.id, { kind: "canteen" });
    AppStore.updateShopMeta(state, b.id, { kind: "stall", parentId: a.id, brand: "  江西小炒  " });
    AppStore.updateShopMeta(state, c.id, { parentId: b.id });
    assert.strictEqual(b.kind, "stall");
    assert.strictEqual(b.parentId, a.id);
    assert.strictEqual(b.brand, "江西小炒");

    // 禁止自引用、2 节点/3 节点成环、悬空 parentId 与未知字段，失败时不改原值。
    const before = JSON.stringify(state);
    throwsWith(AppValidation.ValidationError, "店铺父级不能引用自身", () => {
        AppStore.updateShopMeta(state, a.id, { parentId: a.id });
    });
    throwsWith(AppValidation.ValidationError, "店铺父级存在循环引用", () => {
        AppStore.updateShopMeta(state, a.id, { parentId: b.id });
    });
    throwsWith(AppValidation.ValidationError, "店铺父级存在循环引用", () => {
        AppStore.updateShopMeta(state, a.id, { parentId: c.id });
    });
    throwsWith(AppValidation.ValidationError, "父级店铺不存在", () => {
        AppStore.updateShopMeta(state, a.id, { parentId: 999 });
    });
    throwsWith(AppValidation.ValidationError, "不支持的店铺属性字段：parentid", () => {
        AppStore.updateShopMeta(state, a.id, { parentid: b.id });
    });
    assert.strictEqual(JSON.stringify(state), before, "失败的元数据更新不能半改状态");

    // 归档/恢复不影响历史快照与子级 parentId。
    AppStore.setChoiceArchived(state, a.id, true);
    AppStore.setDishArchived(state, b.id, dishId, true);
    assert.strictEqual(a.archived, true);
    assert.strictEqual(b.parentId, a.id, "归档父级不级联改动子级");
    assert.strictEqual(b.dishes[0].archived, true);
    AppStore.setChoiceArchived(state, a.id, false);
    AppStore.setDishArchived(state, b.id, dishId, false);
    assert.strictEqual(a.archived, false);
    assert.strictEqual(b.dishes[0].archived, false);

    const storedVisit = state.history.find(h => h.id === visit.id);
    assert.strictEqual(storedVisit.spotNameSnapshot, "二楼档口");
    assert.deepStrictEqual(storedVisit.items, [{ dishId: dishId, name: "小炒肉" }]);
    assert.deepStrictEqual(AppStore.validateStateIntegrity(state), { valid: true, issues: [] });
});

test("Phase 2: mergeShops 完整迁移、保留冲突双方、防子树成环并统计元数据上限", function() {
    const state = AppStore.createEmptyState();
    const source = AppStore.addChoice(state, "源沙县").choice;
    const mid = AppStore.addChoice(state, "中间层").choice;
    const target = AppStore.addChoice(state, "目标沙县").choice;
    const sibling = AppStore.addChoice(state, "源店子档口").choice;

    // 拓扑：source -> mid -> target；source -> sibling。合并 source 到 target 必须防环。
    AppStore.updateShopMeta(state, mid.id, { parentId: source.id });
    AppStore.updateShopMeta(state, target.id, { parentId: mid.id });
    AppStore.updateShopMeta(state, sibling.id, { parentId: source.id });

    AppStore.saveDish(state, source.id, null, { name: "拌面", rating: "good", comment: "源店觉得好吃" });
    AppStore.saveDish(state, source.id, null, { name: "蒸饺", rating: "neutral", comment: "一般" });
    AppStore.saveDish(state, source.id, null, { name: "炖罐", rating: "good", comment: "好喝" });
    AppStore.saveDish(state, target.id, null, { name: "拌面", rating: "bad", comment: "目标店偏咸" });
    AppStore.saveDish(state, target.id, null, { name: "蒸饺", rating: "neutral", comment: "一般" });

    const srcBaimian = source.dishes[0].id;
    const srcTunguan = source.dishes[2].id;
    const dstBaimian = target.dishes[0].id;

    // 填满 target 的 locations 到上限 20，使 source 的新地点触发 overflowMeta。
    for (let i = 1; i <= AppValidation.MAX_CHOICE_META_ITEMS; i += 1) {
        AppStore.addChoiceMeta(state, "locations", target.id, "地点" + i);
    }
    AppStore.addChoiceMeta(state, "locations", source.id, "地点1");
    AppStore.addChoiceMeta(state, "locations", source.id, "溢出地点");
    AppStore.addChoiceMeta(state, "aliases", source.id, "沙县");

    const v1 = AppStore.addHistory(state, "拌面", source.id).record;
    const v2 = AppStore.addHistory(state, "炖罐", source.id).record;

    const merged = AppStore.mergeShops(state, source.id, target.id);
    assert.strictEqual(merged.report.removedSource, true);
    assert.strictEqual(merged.report.movedHistoryCount, 2);
    assert.strictEqual(merged.report.movedDishCount, 1);
    assert.strictEqual(merged.report.mergedDishCount, 2);
    assert.strictEqual(merged.report.reparentedChildCount, 2);
    assert.strictEqual(merged.report.insertedAliases, 1);
    assert.strictEqual(merged.report.insertedLocations, 0);
    assert.strictEqual(merged.report.skippedMeta, 2);
    assert.deepStrictEqual(merged.report.overflowMeta, [
        { kind: "locations", value: "溢出地点", reason: "limit_exceeded" }
    ]);

    // 只有真正不同的「拌面」进入 dishConflicts，且完整保留 sourceDish 和 targetDish。
    assert.strictEqual(merged.report.dishConflicts.length, 1);
    assert.strictEqual(merged.report.dishConflicts[0].dishName, "拌面");
    assert.strictEqual(merged.report.dishConflicts[0].resolution, "kept_target");
    assert.strictEqual(merged.report.dishConflicts[0].sourceDish.id, srcBaimian);
    assert.strictEqual(merged.report.dishConflicts[0].sourceDish.rating, "good");
    assert.strictEqual(merged.report.dishConflicts[0].sourceDish.comment, "源店觉得好吃");
    assert.strictEqual(merged.report.dishConflicts[0].targetDish.id, dstBaimian);
    assert.strictEqual(merged.report.dishConflicts[0].targetDish.rating, "bad");
    assert.strictEqual(merged.report.dishConflicts[0].targetDish.comment, "目标店偏咸");

    // 拓扑无环且 source 已移除。
    assert.strictEqual(AppStore.findChoice(state, source.id), null);
    assert.strictEqual(target.parentId, null);
    assert.strictEqual(mid.parentId, target.id);
    assert.strictEqual(sibling.parentId, target.id);

    // 历史快照不变，外键已重映射。
    const movedV1 = state.history.find(h => h.id === v1.id);
    const movedV2 = state.history.find(h => h.id === v2.id);
    assert.strictEqual(movedV1.shopId, target.id);
    assert.strictEqual(movedV1.spotNameSnapshot, "源沙县");
    assert.deepStrictEqual(movedV1.items, [{ dishId: dstBaimian, name: "拌面" }]);
    const newTunguan = target.dishes.find(d => d.name === "炖罐");
    assert.ok(newTunguan && newTunguan.id !== srcTunguan);
    assert.strictEqual(movedV2.shopId, target.id);
    assert.deepStrictEqual(movedV2.items, [{ dishId: newTunguan.id, name: "炖罐" }]);
    assert.deepStrictEqual(AppStore.validateStateIntegrity(state), { valid: true, issues: [] });

    // 自合并拒绝。
    const beforeReject = JSON.stringify(state);
    throwsWith(AppValidation.ValidationError, "不能将店铺合并到自身", () => {
        AppStore.mergeShops(state, target.id, target.id);
    });
    assert.strictEqual(JSON.stringify(state), beforeReject);
});

test("Phase 2: splitShop 保守断开交叉引用并生成结构化警告", function() {
    const state = AppStore.createEmptyState();
    const source = AppStore.addChoice(state, "沙县小吃").choice;
    const child = AppStore.addChoice(state, "挂靠档口").choice;
    AppStore.updateShopMeta(state, child.id, { parentId: source.id });
    AppStore.addChoiceMeta(state, "locations", source.id, "梅园");
    AppStore.addChoiceMeta(state, "locations", source.id, "枫园");
    AppStore.saveDish(state, source.id, null, { name: "拌面", rating: "good", comment: "梅园好吃" });
    AppStore.saveDish(state, source.id, null, { name: "馄饨", rating: "good", comment: "枫园好吃" });
    const baimianId = source.dishes[0].id;
    const huntunId = source.dishes[1].id;

    // vMoveMatched: 迁走且菜品迁走 -> 映射新 ID
    const vMoveMatched = AppStore.addHistory(state, "拌面", source.id).record;
    // vMoveCross: 迁走但引用的菜品留在源店 -> visit_moved_dish_stayed
    const vMoveCross = AppStore.addHistory(state, "馄饨", source.id).record;
    // vStayCross: 留在源店但引用的菜品迁走 -> visit_stayed_dish_moved
    const vStayCross = AppStore.addHistory(state, "拌面", source.id).record;

    // 校验重名与非源店记录被拒绝且不改状态。
    const before = JSON.stringify(state);
    throwsWith(AppValidation.ConflictError, "店名已存在", () => {
        AppStore.splitShop(state, source.id, { name: "沙县小吃" });
    });
    throwsWith(AppValidation.NotFoundError, "菜品不属于源店铺：999", () => {
        AppStore.splitShop(state, source.id, { name: "沙县小吃（梅园）", dishIds: [999] });
    });
    assert.strictEqual(JSON.stringify(state), before);

    const outcome = AppStore.splitShop(state, source.id, {
        name: "沙县小吃（梅园）",
        kind: "shop",
        brand: "沙县小吃",
        parentId: source.id,
        locations: ["梅园"],
        dishIds: [baimianId],
        historyIds: [vMoveMatched.id, vMoveCross.id],
        removeLocationsFromSource: ["梅园"]
    });

    const created = AppStore.findChoice(state, outcome.created.id);
    assert.strictEqual(created.parentId, source.id);
    assert.strictEqual(created.brand, "沙县小吃");
    assert.deepStrictEqual(source.locations.map(x => x.location), ["枫园"]);
    assert.deepStrictEqual(outcome.report.removedSourceLocations, ["梅园"]);
    assert.strictEqual(child.parentId, source.id, "拆店不自动搬走源店已有子级");

    const movedBaimian = created.dishes.find(d => d.name === "拌面");
    assert.ok(movedBaimian && movedBaimian.id !== baimianId);
    assert.strictEqual(source.dishes.find(d => d.id === baimianId), undefined);
    assert.ok(source.dishes.find(d => d.id === huntunId));

    const rMatched = state.history.find(h => h.id === vMoveMatched.id);
    const rMoveCross = state.history.find(h => h.id === vMoveCross.id);
    const rStayCross = state.history.find(h => h.id === vStayCross.id);
    assert.strictEqual(rMatched.shopId, created.id);
    assert.strictEqual(rMatched.spotNameSnapshot, "沙县小吃");
    assert.deepStrictEqual(rMatched.items, [{ dishId: movedBaimian.id, name: "拌面" }]);
    assert.strictEqual(rMoveCross.shopId, created.id);
    assert.deepStrictEqual(rMoveCross.items, [{ dishId: null, name: "馄饨" }]);
    assert.strictEqual(rStayCross.shopId, source.id);
    assert.deepStrictEqual(rStayCross.items, [{ dishId: null, name: "拌面" }]);

    const warnCodes = outcome.report.warnings.map(w => w.code).sort();
    assert.deepStrictEqual(warnCodes, ["visit_moved_dish_stayed", "visit_stayed_dish_moved"]);
    outcome.report.warnings.forEach(w => {
        assert.ok(w.visitId && w.originalDishId && w.dishName && w.reason);
    });
    assert.deepStrictEqual(AppStore.validateStateIntegrity(state), { valid: true, issues: [] });
});

// --------------------------------------------------------------------------
// 修订号
// --------------------------------------------------------------------------

test("每个写操作都会推进修订号", function() {
    const state = seededState();
    const before = state.meta.revision;
    AppStore.addChoice(state, "甲");
    AppStore.addHistory(state, "甲");
    assert.ok(state.meta.revision > before + 1);
});

test("只读操作不推进修订号", function() {
    const state = seededState();
    const before = state.meta.revision;
    AppStore.toApiState(state);
    AppStore.buildExport(state);
    AppStore.previewImport(state, v2Payload([{ name: "甲" }], []));
    AppStore.validateStateIntegrity(state);
    AppStore.existingIndex(state);
    assert.strictEqual(state.meta.revision, before);
});

test("recordVisit 支持多道菜、临时菜和备注，校验失败不修改状态", function() {
    const state = seededState();
    const shop = state.choices[0];
    AppStore.saveDish(state, shop.id, null, {name: "甲", rating: "unrated", comment: ""});
    const a = shop.dishes[0];
    AppStore.saveDish(state, shop.id, null, {name: "乙", rating: "unrated", comment: ""});
    const b = shop.dishes[1];
    const visit = {shopId: shop.id, items: [{dishId:a.id, name:a.name}, {dishId:b.id, name:b.name}, {dishId:null, name:"临时菜"}], note:"午餐"};
    const record = AppStore.recordVisit(state, visit).record;
    assert.equal(state.history.length, 1);
    assert.deepEqual(record.items, visit.items);
    assert.equal(record.note, "午餐");
    assert.equal(record.food, a.name);
    assert.equal(shop.dishes.length, 2);
    const before = JSON.stringify(state);
    assert.throws(() => AppStore.recordVisit(state, {...visit, items:[{dishId:999999, name:"无效"}]}));
    assert.throws(() => AppStore.recordVisit(state, {...visit, note:"a".repeat(201)}));
    assert.equal(JSON.stringify(state), before);
    assert.equal(AppStore.recordVisit(state, {...visit, items:[]}).record.food, shop.name);
    assert.ok(AppStore.validateStateIntegrity(state).valid);
});

console.log("");
if (failures.length) {
    console.log(failures.length + " 个用例失败，共 " + checks + " 个通过");
    process.exitCode = 1;
} else {
    console.log("ok   - store 测试全部通过（" + checks + " 个用例）");
}
