"use strict";

/*
 * 业务状态的纯函数层：候选项/别名/地点/标签/历史的增删改查、导入合并与覆盖、
 * 快照构建。全部是同步的、只依赖传进来的 state 对象，不碰 DOM、不碰网络、
 * 不碰 IndexedDB——持久化在 database.js 里。
 *
 * 拆成这一层的原因和 search.js 一样：index.js 只能靠 DOM 桩在 node 里跑，
 * 而"加了重复候选项之后 id 会不会串位""覆盖导入之后 position 是不是从 0
 * 重排"这类问题必须能用 node 直接断言（tests/test_store.js，合成数据）。
 *
 * state 的形状（database.js 原样存取，不额外包装）：
 *   choices: [{id, name, position, dishes: [{id, name, rating, comment}], aliases: [{id, alias}], locations: [{id, location}], tags: [{id, tag}]}]
 *   history: [{id, shopId, food, selectedAt, seq}]        seq 用来替代 SQLite 的 rowid
 *   meta:    {nextChoiceId, nextDishId, nextAliasId, nextLocationId, nextTagId, nextSeq, initialized, revision}
 *
 * 调用约定：函数直接修改传入的 state（在 IndexedDB 事务里读出来的那份），
 * 并把结果返回给调用方。不做写时复制是因为写入方本来就持有事务内的最新数据，
 * 复制只会让"改了哪几个 store"变得难以判断。
 */
(function(root, factory) {
    var api = factory(
        typeof module === "object" && module.exports ? require("./validation.js") : root.AppValidation
    );
    if (typeof module === "object" && module.exports) {
        module.exports = api;
    }
    if (root) {
        root.AppStore = api;
    }
}(typeof window === "undefined" ? null : window, function(AppValidation) {
    if (!AppValidation) {
        throw new Error("store.js 依赖 validation.js，请确认它在前面加载");
    }

    // 内部快照的结构版本。和 IndexedDB 结构版本（3）、JSON 导出格式版本（5）
    // 都是独立的事，不要合并。
    var SNAPSHOT_SCHEMA_VERSION = 3;

    var META_KINDS = {
        aliases: { field: "alias", label: "别名", idField: "nextAliasId", store: "choices" },
        locations: { field: "location", label: "地点", idField: "nextLocationId", store: "choices" },
        tags: { field: "tag", label: "标签", idField: "nextTagId", store: "choices" }
    };

    function createMeta() {
        return {
            nextChoiceId: 1,
            nextDishId: 1,
            nextAliasId: 1,
            nextLocationId: 1,
            nextTagId: 1,
            nextSeq: 1,
            initialized: false,
            revision: 0
        };
    }

    function createEmptyState() {
        return { choices: [], history: [], meta: createMeta() };
    }

    // 从存储里读回的对象不能直接信：结构升级、手改过的库、写入中断都可能
    // 留下缺字段的记录，缺字段在这里补齐，避免渲染层到处判 undefined。
    function normalizeState(raw) {
        var state = createEmptyState();
        if (!raw || typeof raw !== "object") {
            return state;
        }
        var rawMeta = raw.meta && typeof raw.meta === "object" ? raw.meta : {};
        var meta = createMeta();
        Object.keys(meta).forEach(function(key) {
            if (typeof rawMeta[key] === typeof meta[key]) {
                meta[key] = rawMeta[key];
            }
        });
        state.meta = meta;

        (Array.isArray(raw.choices) ? raw.choices : []).forEach(function(item) {
            if (!item || typeof item !== "object") {
                return;
            }
            var tags = normalizeMetaList(item.tags, "tag");
            var locations = normalizeMetaList(item.locations, "location");
            if (!Array.isArray(item.locations)) {
                var categoryTags = [];
                tags.forEach(function(entry) {
                    if (AppValidation.isLegacyLocation(entry.tag)) {
                        locations.push({ id: entry.id, location: entry.tag });
                    } else {
                        categoryTags.push(entry);
                    }
                });
                tags = categoryTags;
            }
            var choice = {
                id: Number(item.id),
                name: String(item.name === undefined ? "" : item.name),
                position: Number(item.position),
                kind: AppValidation.SPOT_KINDS.includes(item.kind) ? item.kind : "shop",
                parentId: Number.isSafeInteger(item.parentId) && item.parentId > 0 ? item.parentId : null,
                brand: typeof item.brand === "string" && item.brand ? item.brand : null,
                archived: Boolean(item.archived),
                dishes: normalizeDishes(item.dishes),
                aliases: normalizeMetaList(item.aliases, "alias"),
                locations: locations,
                tags: tags
            };
            if (!isFinite(choice.id) || !choice.name) {
                return;
            }
            if (!isFinite(choice.position)) {
                choice.position = state.choices.length;
            }
            state.choices.push(choice);
        });
        state.choices.sort(compareChoices);
        sanitizeParentLinks(state.choices);

        const shops = shopIndex(state);
        const shopById = new Map(state.choices.map(shop => [shop.id, shop]));
        const dishIdsByShop = new Map(state.choices.map(shop => [shop.id, new Set(shop.dishes.map(d => d.id))]));
        (Array.isArray(raw.history) ? raw.history : []).forEach(function(item) {
            if (!item || typeof item !== "object" || item.id === undefined || item.id === null) {
                return;
            }
            var seq = Number(item.seq);
            var rawFood = String(item.food === undefined ? "" : item.food);
            var rawShopId = item.shopId === undefined ? linkedId(shops, rawFood) : item.shopId;
            var resolvedShop = rawShopId !== null && rawShopId !== undefined ? shopById.get(rawShopId) || null : null;
            var shopId = resolvedShop ? resolvedShop.id : null;
            var validDishIds = resolvedShop ? dishIdsByShop.get(resolvedShop.id) : null;
            var items;
            if (Array.isArray(item.items)) {
                items = normalizeVisitItems(item.items, validDishIds);
            } else if (resolvedShop && AppValidation.foldedKey(rawFood) !== AppValidation.foldedKey(resolvedShop.name)) {
                var foodKey = AppValidation.foldedKey(rawFood);
                var matchedDish = resolvedShop.dishes.find(function(dish) {
                    return AppValidation.foldedKey(dish.name) === foodKey;
                });
                items = [{ dishId: matchedDish ? matchedDish.id : null, name: rawFood }];
            } else {
                items = [];
            }
            var spotNameSnapshot = typeof item.spotNameSnapshot === "string"
                ? item.spotNameSnapshot
                : (resolvedShop ? resolvedShop.name : rawFood);
            var note = typeof item.note === "string" ? item.note : "";
            var food = items.length > 0 ? items[0].name : (spotNameSnapshot || rawFood);
            state.history.push({
                id: String(item.id),
                shopId: shopId,
                spotNameSnapshot: spotNameSnapshot,
                items: items,
                note: note,
                food: food,
                selectedAt: String(item.selectedAt === undefined ? "" : item.selectedAt),
                seq: isFinite(seq) ? seq : 0
            });
        });
        state.history.sort(compareHistory);

        // 计数器可能落后于实际数据（比如库是从别处复制来的）：取两者的较大值，
        // 否则新记录会撞上已经存在的 id。
        meta.nextDishId = Math.max(meta.nextDishId, maxOfMeta(state.choices, "dishes") + 1);
        meta.nextChoiceId = Math.max(meta.nextChoiceId, maxOf(state.choices, "id") + 1);
        meta.nextAliasId = Math.max(meta.nextAliasId, maxOfMeta(state.choices, "aliases") + 1);
        meta.nextLocationId = Math.max(meta.nextLocationId, maxOfMeta(state.choices, "locations") + 1);
        meta.nextTagId = Math.max(meta.nextTagId, maxOfMeta(state.choices, "tags") + 1);
        meta.nextSeq = Math.max(meta.nextSeq, maxOf(state.history, "seq") + 1);
        return state;
    }

    function sanitizeParentLinks(choices) {
        var byId = new Map(choices.map(function(shop) { return [shop.id, shop]; }));
        choices.forEach(function(shop) {
            if (shop.parentId === null) {
                return;
            }
            if (shop.parentId === shop.id || !byId.has(shop.parentId)) {
                shop.parentId = null;
            }
        });
        choices.forEach(function(shop) {
            var visited = new Set([shop.id]);
            var cursor = shop.parentId;
            while (cursor !== null) {
                if (visited.has(cursor)) {
                    shop.parentId = null;
                    return;
                }
                visited.add(cursor);
                cursor = byId.get(cursor).parentId;
            }
        });
    }

    function normalizeVisitItems(raw, validDishIds) {
        var items = [];
        (Array.isArray(raw) ? raw : []).forEach(function(item) {
            if (!item || typeof item !== "object" || Array.isArray(item)) {
                return;
            }
            if (typeof item.name !== "string" || !item.name) {
                return;
            }
            var dishId = Number.isSafeInteger(item.dishId) && item.dishId > 0
                && validDishIds && validDishIds.has(item.dishId)
                ? item.dishId
                : null;
            items.push({ dishId: dishId, name: item.name });
        });
        return items;
    }

    function normalizeDishes(raw) {
        var dishes = [];
        var seen = Object.create(null);
        (Array.isArray(raw) ? raw : []).forEach(function(dish) {
            if (!dish || typeof dish !== "object" || Array.isArray(dish)) {
                return;
            }
            if (typeof dish.name !== "string" || !dish.name) {
                return;
            }
            if (!AppValidation.DISH_RATINGS.includes(dish.rating)) {
                return;
            }
            var key = AppValidation.foldedKey(dish.name);
            if (Object.prototype.hasOwnProperty.call(seen, key)) {
                return;
            }
            seen[key] = true;
            var id = Number(dish.id);
            dishes.push({
                id: isFinite(id) ? id : -(dishes.length + 1),
                name: dish.name,
                rating: dish.rating,
                comment: typeof dish.comment === "string" ? dish.comment : "",
                archived: Boolean(dish.archived)
            });
        });
        return dishes;
    }

    function normalizeMetaList(raw, field) {
        var items = [];
        var seen = Object.create(null);
        (Array.isArray(raw) ? raw : []).forEach(function(item) {
            var value = typeof item === "string" ? item : (item && item[field]);
            var id = typeof item === "object" && item ? Number(item.id) : NaN;
            if (typeof value !== "string" || !value) {
                return;
            }
            var key = AppValidation.foldedKey(value);
            if (Object.prototype.hasOwnProperty.call(seen, key)) {
                return;
            }
            seen[key] = true;
            // 没有 id 的条目（手改过的库、更早的结构）给一个负数占位：
            // 它不可能和真实 id 冲突，删除时也不会误删别的条目。
            var record = { id: isFinite(id) ? id : -(items.length + 1) };
            record[field] = value;
            items.push(record);
        });
        return items;
    }

    function maxOf(items, field) {
        return items.reduce(function(acc, item) {
            return item[field] > acc ? item[field] : acc;
        }, 0);
    }

    function maxOfMeta(choices, kind) {
        return choices.reduce(function(acc, choice) {
            return Math.max(acc, maxOf(choice[kind], "id"));
        }, 0);
    }

    // SQLite 侧是 `ORDER BY position, id`。
    function compareChoices(left, right) {
        if (left.position !== right.position) {
            return left.position - right.position;
        }
        return left.id - right.id;
    }

    // SQLite 侧是 `ORDER BY selected_at DESC, rowid DESC`。
    // 字符串比较对同一种口径的 ISO 时间戳就是时间比较（都是 UTC、等长）；
    // rowid 用 seq 替代，seq 大的后插入的排在前面。
    function compareHistory(left, right) {
        if (left.selectedAt !== right.selectedAt) {
            return left.selectedAt < right.selectedAt ? 1 : -1;
        }
        return right.seq - left.seq;
    }

    /*
     * 把外部传来的 id 转成整数，语义对着 database.py 的 `int()`。
     *
     * **不能**用 `Number()`：它把 "0x10" 当十六进制 16、把 "" 和 null 当 0。
     * 后果不是"报错文案不同"，而是**静默操作到另一行**——请求删 id "0x10"
     * 会真的删掉 id 16 那条记录，而电脑版会拒绝。这类错误不会有人发现，
     * 直到用户说"我的别名自己没了"。
     *
     * 只接受十进制整数：数字本身要是整数，字符串去掉首尾空白后要匹配
     * `[+-]?\d+`。比 Python 的 int() 更严一点（它接受 16.0 和 True），
     * 那是故意的：宽进来的都是"本来就不该传"的东西，拒绝比猜安全。
     */
    function coerceId(rawId, message) {
        if (typeof rawId === "number") {
            if (!Number.isSafeInteger(rawId)) {
                throw new AppValidation.ValidationError(message);
            }
            return rawId;
        }
        if (typeof rawId === "string" && /^[+-]?\d+$/.test(rawId.trim())) {
            var parsed = Number(rawId.trim());
            if (Number.isSafeInteger(parsed)) {
                return parsed;
            }
        }
        throw new AppValidation.ValidationError(message);
    }

    function findChoice(state, choiceId) {
        var id = Number(choiceId);
        for (var index = 0; index < state.choices.length; index += 1) {
            if (state.choices[index].id === id) {
                return state.choices[index];
            }
        }
        return null;
    }

    function requireChoice(state, choiceId) {
        var id = coerceId(choiceId, "候选项 ID 无效");
        var choice = findChoice(state, id);
        if (!choice) {
            throw new AppValidation.NotFoundError("候选项不存在");
        }
        return choice;
    }

    function findHistory(state, recordId) {
        var id = String(recordId);
        for (var index = 0; index < state.history.length; index += 1) {
            if (state.history[index].id === id) {
                return state.history[index];
            }
        }
        return null;
    }

    function requireHistory(state, recordId) {
        var record = findHistory(state, recordId);
        if (!record) {
            throw new AppValidation.NotFoundError("历史记录不存在");
        }
        return record;
    }

    function touch(state) {
        state.meta.revision += 1;
        return state;
    }

    // 下一个 position 取当前最大值 +1。SQLite 侧是在 INSERT 内部用子查询算的；
    // 这里读的是同一个事务里刚取出来的 state，等价于那次子查询。
    function nextPosition(state) {
        return state.choices.reduce(function(acc, choice) {
            return choice.position > acc ? choice.position : acc;
        }, -1) + 1;
    }

    function shopIndex(state) {
        return new Map(state.choices.map(shop => [AppValidation.foldedKey(shop.name), shop]));
    }

    function linkedId(index, name) {
        const shop = index.get(AppValidation.foldedKey(name || ""));
        return shop ? shop.id : null;
    }

    function historyForRename(history, shopId, oldName, dishId = null) {
        return history.filter(row => row.shopId === shopId && (dishId === null
            ? row.spotNameSnapshot === oldName
            : row.items.some(item => item.dishId === dishId && item.name === oldName)));
    }

    function renameVisitShop(row, name) {
        row.spotNameSnapshot = name;
        if (!row.items.length) row.food = name;
    }

    function syncHistoryNames(state, options, shopId, oldName, name, dishId = null) {
        if (options?.updateHistory !== true || oldName === name) return 0;
        const rows = historyForRename(state.history, shopId, oldName, dishId);
        for (const row of rows) {
            if (dishId === null) {
                renameVisitShop(row, name);
            } else {
                for (const item of row.items) {
                    if (item.dishId === dishId && item.name === oldName) item.name = name;
                }
                row.food = row.items[0].name;
            }
        }
        return rows.length;
    }

    function renameShop(state, id, rawName, options) {
        const shop = requireChoice(state, id);
        const name = AppValidation.normalizeFood(rawName);
        const existing = linkedId(shopIndex(state), name);
        if (existing && existing !== shop.id) throw new AppValidation.ConflictError("店名已存在");
        const updatedHistoryCount = syncHistoryNames(state, options, shop.id, shop.name, name);
        shop.name = name;
        touch(state);
        const result = { choice: publicChoice(shop) };
        if (options?.updateHistory) result.updatedHistoryCount = updatedHistoryCount;
        return result;
    }

    function saveDish(state, shopId, id, data, options) {
        let updatedHistoryCount = 0;
        const shop = requireChoice(state, shopId);
        const dish = AppValidation.normalizeDish(data);
        const key = AppValidation.foldedKey(dish.name);
        if (shop.dishes.some(d => d.id !== id && AppValidation.foldedKey(d.name) === key)) {
            throw new AppValidation.ConflictError("这家店已有同名菜品");
        }
        if (id == null) {
            shop.dishes.push({ id: state.meta.nextDishId++, ...dish });
        } else {
            const existing = shop.dishes.find(d => d.id === id);
            if (!existing) throw new AppValidation.NotFoundError("菜品不存在");
            const nextArchived = data && data.archived !== undefined ? dish.archived : Boolean(existing.archived);
            updatedHistoryCount = syncHistoryNames(state, options, shop.id, existing.name, dish.name, id);
            Object.assign(existing, dish, { archived: nextArchived });
        }
        touch(state);
        if (options?.updateHistory) return { updatedHistoryCount };
    }

    function cloneDish(dish) {
        return {
            id: dish.id,
            name: dish.name,
            rating: dish.rating,
            comment: typeof dish.comment === "string" ? dish.comment : "",
            archived: Boolean(dish.archived)
        };
    }

    function isPositiveInt(value) {
        return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
    }

    function validateStateIntegrity(state) {
        var issues = [];
        if (!state || typeof state !== "object"
            || !Array.isArray(state.choices) || !Array.isArray(state.history)) {
            issues.push({
                code: "invalid_state_shape",
                message: "状态结构无效：缺少 choices 或 history 数组"
            });
            return { valid: false, issues: issues };
        }

        var choiceById = new Map();
        var seenNameKeys = new Map();
        var dishIdsByShop = new Map();

        state.choices.forEach(function(choice, index) {
            if (!choice || typeof choice !== "object") {
                issues.push({
                    code: "invalid_spot_shape",
                    index: index,
                    message: "店铺记录格式无效"
                });
                return;
            }
            if (!isPositiveInt(choice.id)) {
                issues.push({
                    code: "invalid_spot_id",
                    index: index,
                    spotId: choice.id,
                    message: "店铺 ID 必须是正整数"
                });
            } else if (choiceById.has(choice.id)) {
                issues.push({
                    code: "duplicate_spot_id",
                    spotId: choice.id,
                    message: "店铺 ID 重复：" + choice.id
                });
            } else {
                choiceById.set(choice.id, choice);
            }

            if (typeof choice.name !== "string" || !choice.name.trim()) {
                issues.push({
                    code: "invalid_spot_name",
                    spotId: choice.id,
                    message: "店铺名称不能为空"
                });
            } else {
                var nameKey = AppValidation.foldedKey(choice.name);
                if (seenNameKeys.has(nameKey)) {
                    issues.push({
                        code: "duplicate_spot_name",
                        spotId: choice.id,
                        conflictSpotId: seenNameKeys.get(nameKey),
                        name: choice.name,
                        message: "店铺名称重复：" + choice.name
                    });
                } else {
                    seenNameKeys.set(nameKey, choice.id);
                }
            }

            if (!AppValidation.SPOT_KINDS.includes(choice.kind)) {
                issues.push({
                    code: "invalid_spot_kind",
                    spotId: choice.id,
                    kind: choice.kind,
                    message: "店铺类型无效"
                });
            }
            if (choice.brand !== null && (typeof choice.brand !== "string" || !choice.brand)) {
                issues.push({
                    code: "invalid_spot_brand",
                    spotId: choice.id,
                    brand: choice.brand,
                    message: "店铺品牌字段无效"
                });
            }
            if (typeof choice.archived !== "boolean") {
                issues.push({
                    code: "invalid_spot_archived",
                    spotId: choice.id,
                    archived: choice.archived,
                    message: "店铺归档状态必须是布尔值"
                });
            }

            var dishIds = new Set();
            if (!Array.isArray(choice.dishes)) {
                issues.push({
                    code: "invalid_spot_dishes",
                    spotId: choice.id,
                    message: "店铺菜品列表必须是数组"
                });
            } else {
                var dishNameKeys = new Set();
                choice.dishes.forEach(function(dish, dishIndex) {
                    if (!dish || typeof dish !== "object") {
                        issues.push({
                            code: "invalid_dish_shape",
                            spotId: choice.id,
                            index: dishIndex,
                            message: "菜品记录格式无效"
                        });
                        return;
                    }
                    if (!isPositiveInt(dish.id)) {
                        issues.push({
                            code: "invalid_dish_id",
                            spotId: choice.id,
                            dishId: dish.id,
                            message: "菜品 ID 必须是正整数"
                        });
                    } else if (dishIds.has(dish.id)) {
                        issues.push({
                            code: "duplicate_dish_id",
                            spotId: choice.id,
                            dishId: dish.id,
                            message: "店内菜品 ID 重复：" + dish.id
                        });
                    } else {
                        dishIds.add(dish.id);
                    }
                    if (typeof dish.name !== "string" || !dish.name.trim()) {
                        issues.push({
                            code: "invalid_dish_name",
                            spotId: choice.id,
                            dishId: dish.id,
                            message: "菜品名称不能为空"
                        });
                    } else {
                        var dishKey = AppValidation.foldedKey(dish.name);
                        if (dishNameKeys.has(dishKey)) {
                            issues.push({
                                code: "duplicate_dish_name",
                                spotId: choice.id,
                                dishId: dish.id,
                                name: dish.name,
                                message: "店内菜品名称重复：" + dish.name
                            });
                        } else {
                            dishNameKeys.add(dishKey);
                        }
                    }
                    if (!AppValidation.DISH_RATINGS.includes(dish.rating)) {
                        issues.push({
                            code: "invalid_dish_rating",
                            spotId: choice.id,
                            dishId: dish.id,
                            rating: dish.rating,
                            message: "菜品评价无效"
                        });
                    }
                    if (typeof dish.archived !== "boolean") {
                        issues.push({
                            code: "invalid_dish_archived",
                            spotId: choice.id,
                            dishId: dish.id,
                            archived: dish.archived,
                            message: "菜品归档状态必须是布尔值"
                        });
                    }
                });
            }
            if (isPositiveInt(choice.id)) {
                dishIdsByShop.set(choice.id, dishIds);
            }
        });

        choiceById.forEach(function(choice) {
            if (choice.parentId === null) {
                return;
            }
            if (!isPositiveInt(choice.parentId) || !choiceById.has(choice.parentId)) {
                issues.push({
                    code: "dangling_parent_id",
                    spotId: choice.id,
                    parentId: choice.parentId,
                    message: "店铺父级引用无效或不存在"
                });
                return;
            }
            if (choice.parentId === choice.id) {
                issues.push({
                    code: "self_parent_id",
                    spotId: choice.id,
                    parentId: choice.parentId,
                    message: "店铺父级不能引用自身"
                });
            }
        });

        choiceById.forEach(function(choice) {
            var visited = new Set([choice.id]);
            var chain = [choice.id];
            var cursor = choice.parentId;
            while (cursor !== null && isPositiveInt(cursor) && choiceById.has(cursor)) {
                chain.push(cursor);
                if (visited.has(cursor)) {
                    if (cursor !== choice.id || chain.length > 2) {
                        issues.push({
                            code: "parent_cycle",
                            spotId: choice.id,
                            parentId: cursor,
                            chain: chain,
                            message: "店铺父级存在循环引用"
                        });
                    }
                    return;
                }
                visited.add(cursor);
                cursor = choiceById.get(cursor).parentId;
            }
        });

        var seenVisitIds = new Set();
        state.history.forEach(function(row, index) {
            if (!row || typeof row !== "object") {
                issues.push({
                    code: "invalid_visit_shape",
                    index: index,
                    message: "历史记录格式无效"
                });
                return;
            }
            if (typeof row.id !== "string" || !row.id) {
                issues.push({
                    code: "invalid_visit_id",
                    index: index,
                    visitId: row.id,
                    message: "历史记录 ID 无效"
                });
            } else if (seenVisitIds.has(row.id)) {
                issues.push({
                    code: "duplicate_visit_id",
                    visitId: row.id,
                    message: "历史记录 ID 重复：" + row.id
                });
            } else {
                seenVisitIds.add(row.id);
            }

            if (row.shopId !== null) {
                if (!isPositiveInt(row.shopId) || !choiceById.has(row.shopId)) {
                    issues.push({
                        code: "dangling_visit_shop_id",
                        visitId: row.id,
                        shopId: row.shopId,
                        message: "历史记录引用的店铺不存在"
                    });
                }
            }

            if (!Array.isArray(row.items)) {
                issues.push({
                    code: "invalid_visit_items",
                    visitId: row.id,
                    message: "历史记录 items 必须是数组"
                });
                return;
            }

            var validDishes = row.shopId !== null && isPositiveInt(row.shopId)
                ? dishIdsByShop.get(row.shopId) || null
                : null;
            row.items.forEach(function(item, itemIndex) {
                if (!item || typeof item !== "object"
                    || typeof item.name !== "string" || !item.name.trim()) {
                    issues.push({
                        code: "invalid_visit_item",
                        visitId: row.id,
                        index: itemIndex,
                        message: "历史记录菜品项格式无效"
                    });
                    return;
                }
                if (item.dishId === null) {
                    return;
                }
                if (row.shopId === null) {
                    issues.push({
                        code: "visit_dish_without_shop",
                        visitId: row.id,
                        dishId: item.dishId,
                        dishName: item.name,
                        message: "未关联店铺的历史记录不能引用 dishId"
                    });
                } else if (!isPositiveInt(item.dishId) || !validDishes || !validDishes.has(item.dishId)) {
                    issues.push({
                        code: "dangling_or_cross_shop_dish_id",
                        visitId: row.id,
                        shopId: row.shopId,
                        dishId: item.dishId,
                        dishName: item.name,
                        message: "历史记录引用的菜品不存在或跨店引用"
                    });
                }
            });
        });

        return { valid: issues.length === 0, issues: issues };
    }

    function assertStateIntegrity(state) {
        var result = validateStateIntegrity(state);
        if (!result.valid) {
            var error = new AppValidation.ValidationError(
                "数据完整性校验失败：" + result.issues[0].message
            );
            error.issues = result.issues;
            throw error;
        }
        return result;
    }

    function validateShopParentChange(choices, shopId, nextParentId) {
        if (nextParentId === null) {
            return;
        }
        var byId = new Map();
        choices.forEach(function(item) {
            byId.set(item.id, item);
        });
        if (!isPositiveInt(nextParentId) || !byId.has(nextParentId)) {
            throw new AppValidation.ValidationError("父级店铺不存在");
        }
        if (nextParentId === shopId) {
            throw new AppValidation.ValidationError("店铺父级不能引用自身");
        }
        var visited = new Set([shopId]);
        var cursor = nextParentId;
        while (cursor !== null) {
            if (visited.has(cursor)) {
                throw new AppValidation.ValidationError("店铺父级存在循环引用");
            }
            visited.add(cursor);
            var node = byId.get(cursor);
            cursor = node ? node.parentId : null;
        }
    }

    function deleteDish(state, shopId, id) {
        const shop = requireChoice(state, shopId);
        const index = shop.dishes.findIndex(d => d.id === id);
        if (index < 0) throw new AppValidation.NotFoundError("菜品不存在");
        shop.dishes.splice(index, 1);
        // 与 deleteChoice / clearAllChoices 对齐：断开历史对已删菜品的 dishId 引用，
        // 保留原始菜品名称快照，避免导出 v5 JSON 时留下悬空外键。
        state.history.forEach(function(row) {
            if (row.shopId === shop.id && Array.isArray(row.items)) {
                row.items.forEach(function(item) {
                    if (item.dishId === id) {
                        item.dishId = null;
                    }
                });
            }
        });
        touch(state);
        return { deleted: true };
    }

    function setChoiceArchived(state, choiceId, archived) {
        var shop = requireChoice(state, choiceId);
        if (typeof archived !== "boolean") {
            throw new AppValidation.ValidationError("归档状态无效");
        }
        shop.archived = archived;
        touch(state);
        return { choice: publicChoice(shop) };
    }

    function setDishArchived(state, shopId, dishId, archived) {
        var shop = requireChoice(state, shopId);
        var id = coerceId(dishId, "菜品 ID 无效");
        if (typeof archived !== "boolean") {
            throw new AppValidation.ValidationError("归档状态无效");
        }
        var dish = shop.dishes.find(function(item) { return item.id === id; });
        if (!dish) {
            throw new AppValidation.NotFoundError("菜品不存在");
        }
        dish.archived = archived;
        touch(state);
        return { shopId: shop.id, dish: cloneDish(dish) };
    }

    var ALLOWED_SHOP_META_KEYS = ["kind", "parentId", "brand", "archived"];

    function updateShopMeta(state, choiceId, patch) {
        var shop = requireChoice(state, choiceId);
        if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
            throw new AppValidation.ValidationError("店铺属性参数无效");
        }
        var keys = Object.keys(patch);
        keys.forEach(function(key) {
            if (!ALLOWED_SHOP_META_KEYS.includes(key)) {
                throw new AppValidation.ValidationError("不支持的店铺属性字段：" + key);
            }
        });

        var nextKind = shop.kind;
        var nextParentId = shop.parentId;
        var nextBrand = shop.brand;
        var nextArchived = shop.archived;

        if (patch.kind !== undefined) {
            if (!AppValidation.SPOT_KINDS.includes(patch.kind)) {
                throw new AppValidation.ValidationError("店铺类型无效");
            }
            nextKind = patch.kind;
        }
        if (patch.brand !== undefined) {
            nextBrand = AppValidation.normalizeBrand(patch.brand);
        }
        if (patch.archived !== undefined) {
            if (typeof patch.archived !== "boolean") {
                throw new AppValidation.ValidationError("归档状态无效");
            }
            nextArchived = patch.archived;
        }
        if (patch.parentId !== undefined) {
            if (patch.parentId === null) {
                nextParentId = null;
            } else {
                var parsedParentId = coerceId(patch.parentId, "父级店铺 ID 无效");
                validateShopParentChange(state.choices, shop.id, parsedParentId);
                nextParentId = parsedParentId;
            }
        }

        shop.kind = nextKind;
        shop.parentId = nextParentId;
        shop.brand = nextBrand;
        shop.archived = nextArchived;
        touch(state);
        return { choice: publicChoice(shop) };
    }

    function normalizeSplitMetaList(raw, field, label) {
        if (raw === undefined) {
            return [];
        }
        if (!Array.isArray(raw)) {
            throw new AppValidation.ValidationError(label + "必须是数组");
        }
        var values = [];
        var seen = Object.create(null);
        raw.forEach(function(entry) {
            var value = AppValidation.normalizeFood(entry);
            var key = AppValidation.foldedKey(value);
            if (Object.prototype.hasOwnProperty.call(seen, key)) {
                return;
            }
            seen[key] = true;
            values.push(value);
        });
        if (values.length > AppValidation.MAX_CHOICE_META_ITEMS) {
            throw new AppValidation.ValidationError(
                "每家店最多 " + AppValidation.MAX_CHOICE_META_ITEMS + " 个" + label
            );
        }
        return values;
    }

    function isDescendantOf(choices, candidateId, ancestorId) {
        var byId = new Map();
        choices.forEach(function(item) {
            byId.set(item.id, item);
        });
        var visited = new Set([candidateId]);
        var cursor = byId.get(candidateId) ? byId.get(candidateId).parentId : null;
        while (cursor !== null) {
            if (cursor === ancestorId) {
                return true;
            }
            if (visited.has(cursor)) {
                throw new AppValidation.ValidationError("店铺父级存在循环引用，无法执行合并");
            }
            visited.add(cursor);
            var node = byId.get(cursor);
            cursor = node ? node.parentId : null;
        }
        return false;
    }

    function mergeShops(state, sourceId, targetId, options) {
        var srcId = coerceId(sourceId, "源店铺 ID 无效");
        var dstId = coerceId(targetId, "目标店铺 ID 无效");
        if (srcId === dstId) {
            throw new AppValidation.ValidationError("不能将店铺合并到自身");
        }
        var source = findChoice(state, srcId);
        if (!source) {
            throw new AppValidation.NotFoundError("源店铺不存在");
        }
        var target = findChoice(state, dstId);
        if (!target) {
            throw new AppValidation.NotFoundError("目标店铺不存在");
        }

        // 先检查拓扑：如果 target 位于 source 的子树下，先将 target.parentId 提升为
        // source.parentId，避免随后把 source 的子级挂到 target 时产生自环或循环。
        var targetInSourceSubtree = isDescendantOf(state.choices, target.id, source.id);
        if (targetInSourceSubtree) {
            target.parentId = source.parentId;
        }

        var dishIdMap = new Map();
        var dishConflicts = [];
        var movedDishCount = 0;
        var mergedDishCount = 0;
        var targetDishByKey = new Map(
            target.dishes.map(function(dish) { return [AppValidation.foldedKey(dish.name), dish]; })
        );

        source.dishes.forEach(function(sourceDish) {
            var key = AppValidation.foldedKey(sourceDish.name);
            var targetDish = targetDishByKey.get(key);
            if (targetDish) {
                dishIdMap.set(sourceDish.id, targetDish.id);
                mergedDishCount += 1;
                if (targetDish.rating !== sourceDish.rating
                    || targetDish.comment !== sourceDish.comment
                    || Boolean(targetDish.archived) !== Boolean(sourceDish.archived)) {
                    dishConflicts.push({
                        dishName: targetDish.name,
                        sourceDish: cloneDish(sourceDish),
                        targetDish: cloneDish(targetDish),
                        resolution: "kept_target"
                    });
                }
                return;
            }
            var nextId = state.meta.nextDishId;
            state.meta.nextDishId += 1;
            var added = {
                id: nextId,
                name: sourceDish.name,
                rating: sourceDish.rating,
                comment: typeof sourceDish.comment === "string" ? sourceDish.comment : "",
                archived: Boolean(sourceDish.archived)
            };
            target.dishes.push(added);
            targetDishByKey.set(key, added);
            dishIdMap.set(sourceDish.id, nextId);
            movedDishCount += 1;
        });

        var movedHistoryCount = 0;
        state.history.forEach(function(row) {
            if (row.shopId !== source.id) {
                return;
            }
            if (options?.updateHistory === true && row.spotNameSnapshot === source.name) {
                renameVisitShop(row, target.name);
            }
            row.shopId = target.id;
            if (Array.isArray(row.items)) {
                row.items.forEach(function(item) {
                    if (item.dishId !== null) {
                        item.dishId = dishIdMap.has(item.dishId) ? dishIdMap.get(item.dishId) : null;
                    }
                });
            }
            movedHistoryCount += 1;
        });

        var insertedAliases = 0;
        var insertedLocations = 0;
        var insertedTags = 0;
        var skippedMeta = 0;
        var overflowMeta = [];
        ["aliases", "locations", "tags"].forEach(function(kind) {
            var config = META_KINDS[kind];
            source[kind].forEach(function(entry) {
                var value = entry[config.field];
                var valueKey = AppValidation.foldedKey(value);
                var duplicated = target[kind].some(function(existing) {
                    return AppValidation.foldedKey(existing[config.field]) === valueKey;
                });
                if (duplicated) {
                    skippedMeta += 1;
                    return;
                }
                if (target[kind].length >= AppValidation.MAX_CHOICE_META_ITEMS) {
                    skippedMeta += 1;
                    overflowMeta.push({ kind: kind, value: value, reason: "limit_exceeded" });
                    return;
                }
                var createdMeta = { id: state.meta[config.idField] };
                createdMeta[config.field] = value;
                target[kind].push(createdMeta);
                state.meta[config.idField] += 1;
                if (kind === "aliases") {
                    insertedAliases += 1;
                } else if (kind === "locations") {
                    insertedLocations += 1;
                } else {
                    insertedTags += 1;
                }
            });
        });

        var reparentedChildCount = 0;
        state.choices.forEach(function(choice) {
            if (choice.id !== source.id && choice.id !== target.id && choice.parentId === source.id) {
                choice.parentId = target.id;
                reparentedChildCount += 1;
            }
        });

        // 仅在全部引用迁完后移除 source，并在返回前完成整体完整性断言。
        var sourceSnapshot = { id: source.id, name: source.name };
        state.choices = state.choices.filter(function(choice) {
            return choice.id !== source.id;
        });
        assertStateIntegrity(state);
        touch(state);

        return {
            target: publicChoice(target),
            report: {
                sourceId: sourceSnapshot.id,
                sourceName: sourceSnapshot.name,
                targetId: target.id,
                targetName: target.name,
                movedHistoryCount: movedHistoryCount,
                movedDishCount: movedDishCount,
                mergedDishCount: mergedDishCount,
                dishConflicts: dishConflicts,
                reparentedChildCount: reparentedChildCount,
                insertedAliases: insertedAliases,
                insertedLocations: insertedLocations,
                insertedTags: insertedTags,
                skippedMeta: skippedMeta,
                overflowMeta: overflowMeta,
                removedSource: true
            }
        };
    }

    function splitShop(state, sourceId, spec) {
        var source = requireChoice(state, sourceId);
        if (!spec || typeof spec !== "object" || Array.isArray(spec)) {
            throw new AppValidation.ValidationError("拆店参数无效");
        }
        checkCapacity(state.choices.length + 1);

        var name = AppValidation.normalizeFood(spec.name);
        var nameKey = AppValidation.foldedKey(name);
        if (state.choices.some(function(choice) { return AppValidation.foldedKey(choice.name) === nameKey; })) {
            throw new AppValidation.ConflictError("店名已存在");
        }

        var kind = spec.kind === undefined ? "shop" : spec.kind;
        if (!AppValidation.SPOT_KINDS.includes(kind)) {
            throw new AppValidation.ValidationError("店铺类型无效");
        }
        var brand = spec.brand === undefined ? null : AppValidation.normalizeBrand(spec.brand);
        var archived = spec.archived === undefined ? false : spec.archived;
        if (typeof archived !== "boolean") {
            throw new AppValidation.ValidationError("归档状态无效");
        }
        var parentId = null;
        if (spec.parentId !== undefined && spec.parentId !== null) {
            parentId = coerceId(spec.parentId, "父级店铺 ID 无效");
            if (!isPositiveInt(parentId) || !findChoice(state, parentId)) {
                throw new AppValidation.ValidationError("父级店铺不存在");
            }
        }

        var aliases = normalizeSplitMetaList(spec.aliases, "alias", "别名");
        var locations = normalizeSplitMetaList(spec.locations, "location", "地点");
        var tags = normalizeSplitMetaList(spec.tags, "tag", "标签");

        var rawDishIds = spec.dishIds === undefined ? [] : spec.dishIds;
        if (!Array.isArray(rawDishIds)) {
            throw new AppValidation.ValidationError("dishIds 必须是数组");
        }
        var sourceDishById = new Map(source.dishes.map(function(dish) { return [dish.id, dish]; }));
        var moveDishIdSet = new Set();
        rawDishIds.forEach(function(rawId) {
            var id = coerceId(rawId, "菜品 ID 无效");
            if (moveDishIdSet.has(id)) {
                throw new AppValidation.ValidationError("dishIds 存在重复 ID：" + id);
            }
            if (!sourceDishById.has(id)) {
                throw new AppValidation.NotFoundError("菜品不属于源店铺：" + id);
            }
            moveDishIdSet.add(id);
        });

        var rawHistoryIds = spec.historyIds === undefined ? [] : spec.historyIds;
        if (!Array.isArray(rawHistoryIds)) {
            throw new AppValidation.ValidationError("historyIds 必须是数组");
        }
        var historyById = new Map(state.history.map(function(row) { return [row.id, row]; }));
        var moveHistoryIdSet = new Set();
        rawHistoryIds.forEach(function(rawId) {
            if (typeof rawId !== "string" || !rawId) {
                throw new AppValidation.ValidationError("历史记录 ID 无效");
            }
            if (moveHistoryIdSet.has(rawId)) {
                throw new AppValidation.ValidationError("historyIds 存在重复 ID：" + rawId);
            }
            var row = historyById.get(rawId);
            if (!row) {
                throw new AppValidation.NotFoundError("历史记录不存在：" + rawId);
            }
            if (row.shopId !== source.id) {
                throw new AppValidation.ValidationError("历史记录不属于源店铺：" + rawId);
            }
            moveHistoryIdSet.add(rawId);
        });

        var removeLocationsKeys = new Set();
        if (spec.removeLocationsFromSource !== undefined) {
            if (!Array.isArray(spec.removeLocationsFromSource)) {
                throw new AppValidation.ValidationError("removeLocationsFromSource 必须是数组");
            }
            spec.removeLocationsFromSource.forEach(function(entry) {
                removeLocationsKeys.add(AppValidation.foldedKey(AppValidation.normalizeFood(entry)));
            });
        }

        // 所有参数校验通过后再整体变更 state。
        var newShop = {
            id: state.meta.nextChoiceId,
            name: name,
            position: nextPosition(state),
            kind: kind,
            parentId: parentId,
            brand: brand,
            archived: archived,
            dishes: [],
            aliases: [],
            locations: [],
            tags: []
        };
        state.meta.nextChoiceId += 1;

        var metaInputs = { aliases: aliases, locations: locations, tags: tags };
        ["aliases", "locations", "tags"].forEach(function(metaKind) {
            var config = META_KINDS[metaKind];
            metaInputs[metaKind].forEach(function(value) {
                var entry = { id: state.meta[config.idField] };
                entry[config.field] = value;
                newShop[metaKind].push(entry);
                state.meta[config.idField] += 1;
            });
        });

        var movedDishMap = new Map();
        var keptDishes = [];
        source.dishes.forEach(function(dish) {
            if (!moveDishIdSet.has(dish.id)) {
                keptDishes.push(dish);
                return;
            }
            var nextDishId = state.meta.nextDishId;
            state.meta.nextDishId += 1;
            movedDishMap.set(dish.id, nextDishId);
            newShop.dishes.push({
                id: nextDishId,
                name: dish.name,
                rating: dish.rating,
                comment: typeof dish.comment === "string" ? dish.comment : "",
                archived: Boolean(dish.archived)
            });
        });
        source.dishes = keptDishes;

        var warnings = [];
        state.history.forEach(function(row) {
            if (moveHistoryIdSet.has(row.id)) {
                if (spec.updateHistory === true && row.spotNameSnapshot === source.name) {
                    renameVisitShop(row, newShop.name);
                }
                row.shopId = newShop.id;
                if (Array.isArray(row.items)) {
                    row.items.forEach(function(item) {
                        if (item.dishId === null) {
                            return;
                        }
                        if (movedDishMap.has(item.dishId)) {
                            item.dishId = movedDishMap.get(item.dishId);
                        } else {
                            warnings.push({
                                code: "visit_moved_dish_stayed",
                                visitId: row.id,
                                originalDishId: item.dishId,
                                dishName: item.name,
                                reason: "用餐记录已迁往新店，但原引用菜品仍留在源店，已断开 dishId 并保留菜品名称"
                            });
                            item.dishId = null;
                        }
                    });
                }
                return;
            }
            if (row.shopId === source.id && Array.isArray(row.items)) {
                row.items.forEach(function(item) {
                    if (item.dishId !== null && movedDishMap.has(item.dishId)) {
                        warnings.push({
                            code: "visit_stayed_dish_moved",
                            visitId: row.id,
                            originalDishId: item.dishId,
                            dishName: item.name,
                            reason: "用餐记录仍留在源店，但原引用菜品已迁往新店，已断开 dishId 并保留菜品名称"
                        });
                        item.dishId = null;
                    }
                });
            }
        });

        var removedSourceLocations = [];
        if (removeLocationsKeys.size > 0) {
            source.locations = source.locations.filter(function(entry) {
                var key = AppValidation.foldedKey(entry.location);
                if (removeLocationsKeys.has(key)) {
                    removedSourceLocations.push(entry.location);
                    return false;
                }
                return true;
            });
        }

        state.choices.push(newShop);
        assertStateIntegrity(state);
        touch(state);

        return {
            source: publicChoice(source),
            created: publicChoice(newShop),
            report: {
                sourceId: source.id,
                createdId: newShop.id,
                movedDishCount: movedDishMap.size,
                movedHistoryCount: moveHistoryIdSet.size,
                removedSourceLocations: removedSourceLocations,
                warnings: warnings
            }
        };
    }

    // 限制最终数据总量，避免多次合并产生无法重新导入的备份。
    function checkCapacity(count) {
        if (count > AppValidation.MAX_IMPORT_ITEMS) {
            throw new AppValidation.ValidationError("店铺或历史数量超出备份上限");
        }
    }

    function addChoice(state, rawName) {
        checkCapacity(state.choices.length + 1);
        var name = AppValidation.normalizeFood(rawName);
        var key = AppValidation.foldedKey(name);
        var duplicated = state.choices.some(function(choice) {
            return AppValidation.foldedKey(choice.name) === key;
        });
        if (duplicated) {
            throw new AppValidation.ConflictError("不能添加重复的食物");
        }
        var choice = {
            id: state.meta.nextChoiceId,
            name: name,
            position: nextPosition(state),
            kind: "shop",
            parentId: null,
            brand: null,
            archived: false,
            dishes: [],
            aliases: [],
            locations: [],
            tags: []
        };
        state.meta.nextChoiceId += 1;
        state.choices.push(choice);
        touch(state);
        return { choice: choice };
    }

    function deleteChoice(state, choiceId) {
        var choice = requireChoice(state, choiceId);
        // 别名、地点和标签随候选项一起删除（SQLite 侧靠 ON DELETE CASCADE）；
        // 历史记录不受影响：吃过什么是发生过的事，不该因为改候选列表而消失。
        state.history.forEach(row => {
            if (row.shopId === choice.id) {
                row.shopId = null;
                if (Array.isArray(row.items)) {
                    row.items.forEach(item => { item.dishId = null; });
                }
            }
        });
        state.choices.forEach(item => {
            if (item.parentId === choice.id) item.parentId = null;
        });
        state.choices = state.choices.filter(function(item) {
            return item !== choice;
        });
        touch(state);
        return { deleted: true };
    }

    function addChoiceMeta(state, kind, choiceId, rawValue) {
        var config = META_KINDS[kind];
        if (!config) {
            throw new AppValidation.ValidationError("元数据类型无效");
        }
        // 顺序对着 database.py 的 _add_choice_meta：先校验 id，**再校验值**，
        // 最后才查候选项在不在。反过来的话，"候选项不存在 + 值是空的"会报
        // "候选项不存在"，而电脑版报"食物名称不能为空"。
        var id = coerceId(choiceId, "候选项 ID 无效");
        // 别名、地点和标签与食物名走同一套规范化：否则零宽字符能绕过去重，
        // 「KFC」和「KFC\u200b」会同时挂在一个候选项上。
        var value = AppValidation.normalizeFood(rawValue);
        var choice = findChoice(state, id);
        if (!choice) {
            throw new AppValidation.NotFoundError("候选项不存在");
        }
        var items = choice[kind];
        var key = AppValidation.foldedKey(value);
        var duplicated = items.some(function(item) {
            return AppValidation.foldedKey(item[config.field]) === key;
        });
        if (duplicated) {
            throw new AppValidation.ConflictError("该候选项已有这个" + config.label);
        }
        if (items.length >= AppValidation.MAX_CHOICE_META_ITEMS) {
            throw new AppValidation.ConflictError(
                "每个候选项最多 " + AppValidation.MAX_CHOICE_META_ITEMS + " 个" + config.label
            );
        }
        // 响应形状对着 server.py：别名/地点/标签接口返回 {alias: {id, alias}}，
        // 前端用 added[field].id 拿新条目。
        var result = { id: state.meta[config.idField] };
        result[config.field] = value;
        items.push({ id: result.id, [config.field]: value });
        state.meta[config.idField] += 1;
        touch(state);
        var response = {};
        response[config.field] = result;
        return response;
    }

    function deleteChoiceMeta(state, kind, choiceId, metaId) {
        var config = META_KINDS[kind];
        if (!config) {
            throw new AppValidation.ValidationError("元数据类型无效");
        }
        var id = coerceId(choiceId, "候选项 ID 无效");
        var targetId = coerceId(metaId, "条目 ID 无效");
        // 对着 database.py 的 _delete_choice_meta：它只按 (id, choice_id) 删，
        // **不**先查候选项存不存在。所以候选项不存在时两边都必须报
        // "别名不存在"，而不是"候选项不存在"。
        var found = null;
        state.choices.forEach(function(item) {
            if (item.id === id) {
                found = item;
            }
        });
        if (found) {
            var before = found[kind].length;
            found[kind] = found[kind].filter(function(entry) {
                return entry.id !== targetId;
            });
            // 候选项在、条目不在，也是"别名不存在"。
            if (found[kind].length !== before) {
                touch(state);
                return { deleted: true };
            }
        }
        throw new AppValidation.NotFoundError(config.label + "不存在");
    }

    function buildVisitSnapshot(shop, food) {
        if (!shop) {
            return { spotNameSnapshot: food, items: [] };
        }
        var foodKey = AppValidation.foldedKey(food);
        if (foodKey === AppValidation.foldedKey(shop.name)) {
            return { spotNameSnapshot: shop.name, items: [] };
        }
        var matchedDish = shop.dishes.find(function(dish) {
            return AppValidation.foldedKey(dish.name) === foodKey;
        });
        return {
            spotNameSnapshot: shop.name,
            items: [{ dishId: matchedDish ? matchedDish.id : null, name: food }]
        };
    }

    function addHistory(state, rawFood, rawShopId) {
        checkCapacity(state.history.length + 1);
        const food = AppValidation.normalizeFood(rawFood);
        const inferredShopId = rawShopId === undefined ? linkedId(shopIndex(state), food) : undefined;
        const shop = rawShopId === undefined
            ? (inferredShopId === null ? null : findChoice(state, inferredShopId))
            : rawShopId === null ? null : requireChoice(state, rawShopId);
        const shopId = shop ? shop.id : null;
        const snapshot = buildVisitSnapshot(shop, food);
        return appendVisit(state, shopId, snapshot, "");
    }

    // New structured entry point. Linked names use the current shop's menu;
    // temporary dishes never create or modify menu entries.
    function recordVisit(state, visit) {
        if (!visit || typeof visit !== "object" || !Array.isArray(visit.items)) {
            throw new AppValidation.ValidationError("用餐记录格式无效");
        }
        checkCapacity(state.history.length + 1);
        const shop = requireChoice(state, visit.shopId);
        const dishIds = new Set(shop.dishes.filter(dish => !dish.archived).map(dish => dish.id));
        const items = visit.items.map(item => {
            const normalized = AppValidation.normalizeVisitItem(item, dishIds);
            if (normalized.dishId !== null) {
                normalized.name = shop.dishes.find(dish => dish.id === normalized.dishId).name;
            }
            return normalized;
        });
        const note = AppValidation.normalizeNote(visit.note);
        return appendVisit(state, shop.id, { spotNameSnapshot: shop.name, items }, note);
    }

    function appendVisit(state, shopId, snapshot, note) {
        var record = {
            id: AppValidation.createHistoryId(),
            shopId: shopId,
            spotNameSnapshot: snapshot.spotNameSnapshot,
            items: snapshot.items,
            note: note,
            food: snapshot.items[0]?.name ?? snapshot.spotNameSnapshot,
            selectedAt: AppValidation.utcNow(),
            seq: state.meta.nextSeq
        };
        state.meta.nextSeq += 1;
        state.history.push(record);
        touch(state);
        return { record: publicHistory(record) };
    }

    function updateHistory(state, recordId, rawFood, rawSelectedAt, rawShopId, names) {
        // 顺序对着 database.py 的 update_history：**先校验食物名**，再查记录。
        // 反过来的话，"id 不存在 + 食物名不合法"会报"历史记录不存在"，
        // 而电脑版报"食物名称不能为空"——同一个请求在两边的解释不一样。
        var food = AppValidation.normalizeFood(rawFood);
        var record = requireHistory(state, recordId);
        if (!AppValidation.isEditableTimestamp(record.selectedAt)) {
            throw new AppValidation.ValidationError(
                "时间损坏或落在未来的历史记录只能删除，不能编辑"
            );
        }
        var selectedAt = AppValidation.parseTimestamp(rawSelectedAt);
        // 未来时间单独拦掉：避免和前端"不能是未来"的说法不一致。
        if (new Date(selectedAt).getTime() > Date.now()) {
            throw new AppValidation.ValidationError("选择时间不能晚于现在");
        }
        // 逐项纠正快照名称，保留关联、顺序与备注。旧调用仍可按 food 重建记录。
        if (names !== undefined) {
            if (record.shopId !== rawShopId || !Array.isArray(names?.items)
                || names.items.length !== record.items.length
                || names.items.some((item, i) => item?.dishId !== record.items[i].dishId)) {
                throw new AppValidation.ConflictError("用餐记录关联已变化，请刷新后重试");
            }
            const spot = names.spotNameSnapshot === "" && record.items.length
                ? "" : AppValidation.normalizeFood(names.spotNameSnapshot);
            const items = names.items.map(item => ({
                dishId: item.dishId, name: AppValidation.normalizeFood(item.name)
            }));
            record.spotNameSnapshot = spot;
            record.items = items;
            record.food = items[0]?.name ?? spot;
            record.selectedAt = selectedAt;
            touch(state);
            return { record: publicHistory(record) };
        }
        var previousShopId = record.shopId;
        var previousFood = record.food;
        if (rawShopId !== undefined) {
            record.shopId = rawShopId === null ? null : requireChoice(state, rawShopId).id;
        } else if (record.food !== food) {
            record.shopId = linkedId(shopIndex(state), food);
        }
        var nextShop = record.shopId !== null ? findChoice(state, record.shopId) : null;
        if (record.shopId !== previousShopId || previousFood !== food) {
            var snapshot = buildVisitSnapshot(nextShop, food);
            record.spotNameSnapshot = snapshot.spotNameSnapshot;
            record.items = snapshot.items;
        }
        record.food = food;
        record.selectedAt = selectedAt;
        touch(state);
        return { record: publicHistory(record) };
    }

    function deleteHistory(state, recordId) {
        var record = requireHistory(state, recordId);
        state.history = state.history.filter(function(item) {
            return item !== record;
        });
        touch(state);
        return { deleted: true };
    }

    function clearHistory(state) {
        state.history = [];
        touch(state);
        return { cleared: true };
    }

    function clearAllChoices(state) {
        state.history.forEach(row => {
            row.shopId = null;
            if (Array.isArray(row.items)) {
                row.items.forEach(item => { item.dishId = null; });
            }
        });
        state.choices = [];
        touch(state);
        return { cleared: true };
    }

    // 破坏性操作前的一致副本。存的是完整内部状态：恢复时不需要"重新算一遍"，
    // 也就不存在算错的可能。
    function buildSnapshot(state, createdAt) {
        return {
            schemaVersion: SNAPSHOT_SCHEMA_VERSION,
            createdAt: createdAt || AppValidation.utcNow(),
            choices: JSON.parse(JSON.stringify(state.choices)),
            history: JSON.parse(JSON.stringify(state.history)),
            meta: JSON.parse(JSON.stringify(state.meta))
        };
    }

    // 回复给前端的状态。editable/deletable 由这里算（SQLite 版是后端算的），
    // 前端只读这两个字段，不自己判断日期。
    function publicHistory(record) {
        var items = Array.isArray(record.items)
            ? record.items.map(function(item) { return { dishId: item.dishId, name: item.name }; })
            : [];
        var spotNameSnapshot = typeof record.spotNameSnapshot === "string"
            ? record.spotNameSnapshot
            : String(record.food === undefined ? "" : record.food);
        var food = items.length > 0 ? items[0].name : (spotNameSnapshot || record.food);
        return {
            id: record.id,
            shopId: record.shopId,
            spotNameSnapshot: spotNameSnapshot,
            items: items,
            note: typeof record.note === "string" ? record.note : "",
            food: food,
            selectedAt: record.selectedAt,
            editable: AppValidation.isEditableTimestamp(record.selectedAt),
            deletable: AppValidation.isDeletableTimestamp(record.selectedAt)
        };
    }

    function publicChoice(choice) {
        return {
            id: choice.id,
            name: choice.name,
            kind: AppValidation.SPOT_KINDS.includes(choice.kind) ? choice.kind : "shop",
            locations: choice.locations.map(function(item) {
                return { id: item.id, location: item.location };
            }),
            parentId: choice.parentId === undefined ? null : choice.parentId,
            brand: choice.brand === undefined ? null : choice.brand,
            aliases: choice.aliases.map(function(item) {
                return { id: item.id, alias: item.alias };
            }),
            tags: choice.tags.map(function(item) {
                return { id: item.id, tag: item.tag };
            }),
            archived: Boolean(choice.archived),
            dishes: choice.dishes.map(dish => ({
                id: dish.id,
                name: dish.name,
                rating: dish.rating,
                comment: typeof dish.comment === "string" ? dish.comment : "",
                archived: Boolean(dish.archived)
            }))
        };
    }

    function toApiState(state) {
        return {
            choices: state.choices.slice().sort(compareChoices).map(publicChoice),
            history: state.history.slice().sort(compareHistory).map(publicHistory)
        };
    }

    // 现有候选项的去重键集合、现有历史 id -> [食物, 时间]，给预览算
    // existingChoiceCount / historyIdConflictCount 用。
    function existingIndex(state) {
        var choices = Object.create(null);
        state.choices.forEach(function(choice) {
            choices[AppValidation.foldedKey(choice.name)] = true;
        });
        var history = Object.create(null);
        state.history.forEach(function(record) {
            history[record.id] = [record.food, record.selectedAt];
        });
        return { choices: choices, history: history };
    }

    function parsePreviewTimestamp(value) {
        if (typeof value !== "string" || !value.trim() || !AppValidation.isParseableTimestamp(value)) {
            return null;
        }
        try {
            var epoch = Date.parse(AppValidation.parseTimestamp(value, null));
            return isFinite(epoch) ? epoch : null;
        } catch (error) {
            return null;
        }
    }

    function previewImport(state, payload) {
        var cleaned = AppValidation.prepareImport(payload);
        var index = existingIndex(state);
        const preview = importChoices(normalizeState(state), cleaned.data.choices);
        cleaned.summary.dishConflicts = preview.dishConflicts;
        var summary = AppValidation.summarizeAgainstExisting(
            cleaned.summary, cleaned.data, index.choices, index.history
        );
        var backupChoiceKeys = new Set(cleaned.data.choices.map(function(entry) {
            return AppValidation.foldedKey(entry.name);
        }));
        var backupHistoryIds = new Set(cleaned.data.history.map(function(record) {
            return record.id;
        }));
        var backupExportedMs = parsePreviewTimestamp(payload.exportedAt);
        var localDishCount = 0;
        var replaceRemovedChoiceCount = 0;
        state.choices.forEach(function(choice) {
            localDishCount += Array.isArray(choice.dishes) ? choice.dishes.length : 0;
            if (!backupChoiceKeys.has(AppValidation.foldedKey(choice.name))) {
                replaceRemovedChoiceCount += 1;
            }
        });
        var localLatestMs = null;
        var localLatestHistoryAt = null;
        var replaceRemovedHistoryCount = 0;
        var replaceNewerHistoryCount = 0;
        state.history.forEach(function(record) {
            var ms = parsePreviewTimestamp(record.selectedAt);
            if (ms !== null && (localLatestMs === null || ms > localLatestMs)) {
                localLatestMs = ms;
                localLatestHistoryAt = record.selectedAt;
            }
            if (!backupHistoryIds.has(record.id)) {
                replaceRemovedHistoryCount += 1;
                if (backupExportedMs !== null && ms !== null && ms > backupExportedMs) {
                    replaceNewerHistoryCount += 1;
                }
            }
        });
        summary.backupExportedAt = backupExportedMs !== null ? payload.exportedAt : null;
        summary.localChoiceCount = state.choices.length;
        summary.localHistoryCount = state.history.length;
        summary.localDishCount = localDishCount;
        summary.localLatestHistoryAt = localLatestHistoryAt;
        summary.replaceRemovedChoiceCount = replaceRemovedChoiceCount;
        summary.replaceRemovedHistoryCount = replaceRemovedHistoryCount;
        summary.replaceNewerHistoryCount = replaceNewerHistoryCount;
        return {
            data: cleaned.data,
            summary: summary
        };
    }

    /*
     * _import_choices 的移植：按名字插入或复用候选项，并合并别名、地点与标签。
     *
     * 合并导入时已存在的候选项必须复用，否则别名会挂到一个刚被去重拒绝、
     * 实际并不存在的新 id 上。上限也要在同一个事务里判：只截断单份备份不够，
     * 同一份备份反复 merge、或多份备份依次 merge 都会把并集越堆越大。
     */
    function importChoices(state, entries, replace) {
        const ids = new Map();
        const dishIds = new Map();
        const createdChoices = [];
        let dishConflicts = 0;
        let insertedDishes = 0;
        var existing = Object.create(null);
        state.choices.forEach(function(choice) {
            existing[AppValidation.foldedKey(choice.name)] = choice;
        });
        let position = nextPosition(state);
        var insertedChoices = 0;
        var insertedAliases = 0;
        var insertedLocations = 0;
        var insertedTags = 0;
        var skippedMeta = 0;

        entries.forEach(function(entry) {
            var key = AppValidation.foldedKey(entry.name);
            var choice = existing[key];
            if (!choice) {
                choice = {
                    id: replace && entry.id ? entry.id : state.meta.nextChoiceId++,
                    name: entry.name,
                    position: replace && entry.id ? entry.position : position++,
                    kind: AppValidation.SPOT_KINDS.includes(entry.kind) ? entry.kind : "shop",
                    parentId: null,
                    brand: entry.brand === undefined ? null : entry.brand,
                    archived: Boolean(entry.archived),
                    dishes: [],
                    aliases: [],
                    locations: [],
                    tags: []
                };

                state.choices.push(choice);
                existing[key] = choice;
                insertedChoices += 1;
                createdChoices.push({ choice, rawParentId: entry.parentId === undefined ? null : entry.parentId });
            }
            ids.set(entry.id, choice.id);
            const dishMap = new Map();
            const dishes = new Map(choice.dishes.map(d => [AppValidation.foldedKey(d.name), d]));
            for (const dish of entry.dishes || []) {
                const local = dishes.get(AppValidation.foldedKey(dish.name));
                if (local) {
                    if (dish.id !== undefined) dishMap.set(dish.id, local.id);
                    if (local.rating !== dish.rating || local.comment !== dish.comment
                        || Boolean(local.archived) !== Boolean(dish.archived)) {
                        dishConflicts++;
                    }
                    continue;
                }
                const nextId = replace ? dish.id : state.meta.nextDishId++;
                choice.dishes.push({
                    id: nextId,
                    name: dish.name,
                    rating: dish.rating,
                    comment: typeof dish.comment === "string" ? dish.comment : "",
                    archived: Boolean(dish.archived)
                });
                if (dish.id !== undefined) dishMap.set(dish.id, nextId);
                insertedDishes++;
            }
            if (entry.id !== undefined) dishIds.set(entry.id, dishMap);
            ["aliases", "locations", "tags"].forEach(function(kind) {
                var config = META_KINDS[kind];
                entry[kind].forEach(function(value) {
                    var valueKey = AppValidation.foldedKey(value);
                    var duplicated = choice[kind].some(function(item) {
                        return AppValidation.foldedKey(item[config.field]) === valueKey;
                    });
                    if (duplicated || choice[kind].length >= AppValidation.MAX_CHOICE_META_ITEMS) {
                        // 已经存在的同义项、或已经到上限：都不算新增。
                        skippedMeta += 1;
                        return;
                    }
                    var record = { id: state.meta[config.idField] };
                    record[config.field] = value;
                    choice[kind].push(record);
                    state.meta[config.idField] += 1;
                    if (kind === "aliases") {
                        insertedAliases += 1;
                    } else if (kind === "locations") {
                        insertedLocations += 1;
                    } else {
                        insertedTags += 1;
                    }
                });
            });
        });

        createdChoices.forEach(function(item) {
            if (item.rawParentId !== null && ids.has(item.rawParentId)) {
                item.choice.parentId = ids.get(item.rawParentId);
            }
        });
        sanitizeParentLinks(state.choices);

        return {
            ids, dishIds, dishConflicts, insertedDishes,
            insertedChoices: insertedChoices,
            insertedAliases: insertedAliases,
            insertedLocations: insertedLocations,
            insertedTags: insertedTags,
            skippedMeta: skippedMeta
        };
    }

    /*
     * apply_import 的移植。
     *
     * 调用方（database.js）负责在同一事务里先把快照写好，再调用这个函数；
     * 这里只改内存状态。覆盖导入时"先快照再删"的顺序不能反过来。
     */
    function applyImport(state, payload, mode) {
        if (mode !== "merge" && mode !== "replace") {
            throw new AppValidation.ValidationError("导入模式无效");
        }
        var cleaned = AppValidation.prepareImport(payload);
        if (mode === "replace" && cleaned.data.choices.length === 0
            && cleaned.data.history.length === 0) {
            // 空备份不能用来清空数据库：这几乎总是"选错文件"，而不是本意。
            throw new AppValidation.ValidationError("备份中没有数据，已阻止覆盖导入");
        }

        var summary = cleaned.summary;
        var inserted;
        var skippedConflictCount = 0;

        if (mode === "replace") {
            state.choices = [];
            state.history = [];
        }
        inserted = importChoices(state, cleaned.data.choices, mode === "replace");
        const shops = shopIndex(state);
        const known = new Set(state.history.map(row => row.id));
        // 相同时间按 seq 倒序展示，倒序分配才能保持备份顺序。
        const records = cleaned.data.history;
        if (payload.schemaVersion === 3 || payload.schemaVersion === 4
            || payload.schemaVersion === AppValidation.SCHEMA_VERSION) {
            records.reverse();
        }
        for (const record of records) {
            if (known.has(record.id)) {
                skippedConflictCount++;
                continue;
            }
            const isLegacyV2 = record.shopId === undefined;
            const shopId = isLegacyV2
                ? linkedId(shops, record.food)
                : (record.shopId === null ? null : inserted.ids.get(record.shopId) || null);
            const dishMap = !isLegacyV2 && record.shopId !== null ? inserted.dishIds.get(record.shopId) : null;
            const items = Array.isArray(record.items)
                ? record.items.map(function(item) {
                    const mappedDishId = item.dishId !== null && dishMap ? (dishMap.get(item.dishId) ?? null) : null;
                    return { dishId: mappedDishId, name: item.name };
                })
                : [];
            const resolvedShop = shopId !== null ? findChoice(state, shopId) : null;
            const spotNameSnapshot = isLegacyV2
                ? (resolvedShop ? resolvedShop.name : record.food)
                : (typeof record.spotNameSnapshot === "string" ? record.spotNameSnapshot : record.food);
            const note = typeof record.note === "string" ? record.note : "";
            const food = items.length > 0 ? items[0].name : (spotNameSnapshot || record.food);
            state.history.push({
                id: record.id,
                shopId: shopId,
                spotNameSnapshot: spotNameSnapshot,
                items: items,
                note: note,
                food: food,
                selectedAt: record.selectedAt,
                seq: state.meta.nextSeq++
            });
        }
        state.meta.nextDishId = Math.max(state.meta.nextDishId, maxOfMeta(state.choices, "dishes") + 1);
        checkCapacity(state.choices.length);
        checkCapacity(state.history.length);
        summary.dishConflicts = inserted.dishConflicts;
        summary.insertedDishes = inserted.insertedDishes;

        // 计数器只前进不后退：覆盖导入之后如果沿用旧的最大值，下一次新增候选项
        // 会撞上刚导入进来的 id。
        state.meta.nextChoiceId = Math.max(state.meta.nextChoiceId, maxOf(state.choices, "id") + 1);
        state.meta.nextAliasId = Math.max(state.meta.nextAliasId, maxOfMeta(state.choices, "aliases") + 1);
        state.meta.nextLocationId = Math.max(state.meta.nextLocationId, maxOfMeta(state.choices, "locations") + 1);
        state.meta.nextTagId = Math.max(state.meta.nextTagId, maxOfMeta(state.choices, "tags") + 1);
        state.meta.nextSeq = Math.max(state.meta.nextSeq, maxOf(state.history, "seq") + 1);
        // 导入过数据就说明"这台设备已经投入使用"，不要再播种默认候选项。
        // 对着 database.py 的 apply_import：它在同一处把 browser_v1_migrated
        // 置成 true。不置位的话，"先合并导入、再 initialize"会把 8 个默认
        // 候选项追加到导入的数据后面——用户会看到一堆自己没加过的条目。
        // 正常流程下 initialize() 在页面加载时就跑过了，但直接调 AppApi
        // （或将来改了初始化顺序）就会踩到。
        state.meta.initialized = true;
        touch(state);

        summary.insertedChoiceCount = inserted.insertedChoices;
        summary.insertedAliasCount = inserted.insertedAliases;
        summary.insertedLocationCount = inserted.insertedLocations;
        summary.insertedTagCount = inserted.insertedTags;
        summary.skippedMetaCount = inserted.skippedMeta;
        summary.skippedConflictCount = skippedConflictCount;
        return { summary: summary, state: state };
    }

    /*
     * 首次启动的默认候选项。判断依据是 metadata 里的 initialized 标记，
     * 不是"候选列表为空"：用户把候选项全删光是合法状态，那时重新种一遍
     * 默认值等于把删除操作撤销了。
     */
    function initializeIfNeeded(state) {
        if (state.meta.initialized) {
            return { seeded: 0 };
        }
        var seeded = importChoices(state, AppValidation.DEFAULT_CHOICE_DATA).insertedChoices;
        state.meta.initialized = true;
        return { seeded: seeded };
    }

    // 导出载荷。取一致状态这件事由调用方在一个 readonly 事务里完成。
    function buildExport(state, exportedAt) {
        return AppValidation.buildExportPayload(
            state.choices.slice().sort(compareChoices),
            state.history.slice().sort(compareHistory),
            exportedAt
        );
    }

    return {
        SNAPSHOT_SCHEMA_VERSION: SNAPSHOT_SCHEMA_VERSION,
        META_KINDS: META_KINDS,
        // 转发两个 validation 里的常量：database.js 只加载 store.js，
        // 不该为了拿一个数字再去 require 一次 validation。
        SNAPSHOT_LIMIT: AppValidation.SNAPSHOT_LIMIT,
        foldedKey: AppValidation.foldedKey,
        // 错误类也转发出去：上层（api-local.js、database.js）判断"这是业务拒绝
        // 还是存储故障"时，不想到处再 require 一次 validation.js。
        ValidationError: AppValidation.ValidationError,
        ConflictError: AppValidation.ConflictError,
        NotFoundError: AppValidation.NotFoundError,
        createMeta: createMeta,
        createEmptyState: createEmptyState,
        normalizeState: normalizeState,
        compareChoices: compareChoices,
        compareHistory: compareHistory,
        findChoice: findChoice,
        findHistory: findHistory,
        historyForRename, renameShop, saveDish, deleteDish,
        validateStateIntegrity: validateStateIntegrity,
        assertStateIntegrity: assertStateIntegrity,
        setChoiceArchived: setChoiceArchived,
        setDishArchived: setDishArchived,
        updateShopMeta: updateShopMeta,
        mergeShops: mergeShops,
        splitShop: splitShop,
        addChoice: addChoice,
        deleteChoice: deleteChoice,
        addChoiceMeta: addChoiceMeta,
        deleteChoiceMeta: deleteChoiceMeta,
        addHistory: addHistory,
        recordVisit: recordVisit,
        updateHistory: updateHistory,
        deleteHistory: deleteHistory,
        clearHistory: clearHistory,
        clearAllChoices: clearAllChoices,
        buildSnapshot: buildSnapshot,
        publicChoice: publicChoice,
        publicHistory: publicHistory,
        toApiState: toApiState,
        existingIndex: existingIndex,
        previewImport: previewImport,
        importChoices: importChoices,
        applyImport: applyImport,
        initializeIfNeeded: initializeIfNeeded,
        buildExport: buildExport
    };
}));
