"use strict";
const assert = require("node:assert/strict");
const { createFakeIndexedDB } = require("./helpers/fake-indexeddb");
const database = require("../pwa/database");
const store = require("../pwa/store");
const search = require("../search");
const db = () => database.create({ indexedDB: createFakeIndexedDB() });
const legacy = {
    app: "what-should-we-eat", schemaVersion: 2,
    choices: [{ name: "茶馆", aliases: ["Tea"], tags: ["早餐"] }, "面店"],
    history: ["茶馆", "旧店"].map((food, i) => ({
        food, id: String(i), selectedAt: "2026-01-01T00:00:00.000Z"
    }))
};

async function main() {
    const source = db();
    await source.applyImport(legacy, "replace");
    const initial = await source.getState();
    const [tea, noodles] = initial.choices;
    assert.equal(initial.history.find(h => h.food === "茶馆").shopId, tea.id);
    assert.equal(initial.history.find(h => h.food === "旧店").shopId, null);
    const dish = { name: "包子", comment: "少盐 🌶️ <b>&", rating: "good" };
    await source.saveDish(tea.id, null, dish);
    await source.saveDish(noodles.id, null, dish);
    await assert.rejects(source.saveDish(tea.id, null, dish), /同名/);
    await assert.rejects(source.saveDish(tea.id, null, {...dish, comment:"x".repeat(201)}), /200/);
    const id = (await source.getState()).choices[0].dishes[0].id;
    await source.saveDish(tea.id, id, {...dish, name:"小笼包", rating:"bad"});
    await source.renameShop(tea.id, "新茶馆");
    const backup = await source.buildExport();
    assert.equal(search.searchChoices(backup.shops, "小笼包").matches.length, 1);
    const target = db();
    await target.initialize();
    await target.applyImport(JSON.parse(JSON.stringify(backup)), "replace");
    const restored = await target.buildExport();
    assert.deepEqual({...restored, exportedAt:backup.exportedAt}, backup);
    await target.deleteDish(tea.id, id);
    await target.deleteChoice(tea.id);
    assert.ok((await target.getState()).history.every(r => r.shopId === null));
    await target.applyImport(backup, "replace");
    const snap = (await target.listSnapshots())[0];
    await target.restoreSnapshot(snap.id);
    assert.equal((await target.getState()).choices.length, 1);
    await target.restoreSnapshot((await target.listSnapshots())[0].id);
    assert.deepEqual((await target.buildExport()).shops, backup.shops);
    for (const corrupt of [
        b => b.schemaVersion = 4,
        b => b.shops[0].dishes[0].rating = "unknown",
        b => b.shops[0].dishes.push(b.shops[0].dishes[0]),
        b => b.history[0].shopId = 999,
        b => b.shops[1].id = b.shops[0].id
    ]) {
        const copy = structuredClone(backup);
        corrupt(copy);
        await assert.rejects(target.applyImport(copy, "replace"));
        assert.deepEqual((await target.buildExport()).shops, backup.shops);
    }
    const merged = db();
    await merged.addChoice("占用 ID");
    await merged.applyImport(backup, "merge");
    await merged.applyImport(backup, "merge");
    const state = await merged.getState();
    assert.equal(state.choices.length, 3);
    assert.equal(state.choices[1].dishes.length, 1);
    assert.equal(state.history.find(r => r.food === "茶馆").shopId, state.choices[1].id);
    backup.shops[0].dishes[0].comment = "不同";
    assert.equal((await merged.previewImport(backup)).summary.dishConflicts, 1);
    await merged.applyImport(backup, "merge");
    assert.equal((await merged.getState()).choices[1].dishes[0].comment, dish.comment);
    const migrated = store.normalizeState({choices:[{id:5,name:"茶馆"}], history:legacy.history});
    assert.equal(migrated.history.find(r => r.food === "茶馆").shopId, 5);
    console.log("ok   - 店铺、菜品、历史关联、备份往返、冲突及恢复");
}
main().catch(error => { console.error(error); process.exitCode = 1; });
