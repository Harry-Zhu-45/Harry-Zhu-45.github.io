"use strict";

/*
 * 业务校验规则的纯函数实现：食物名规范化、时间戳解析、历史记录规范化、
 * 导入清洗。浏览器和 node 共用（UMD，和 search.js 同一套写法）。
 *
 * 这些规则本来只写在 database.py 里。PWA 版没有 Python 进程，如果这里"大概
 * 差不多"地重写一遍，电脑版拒绝的名字手机会收下、两边导出的备份会互相不认。
 * 所以逐条对齐 database.py，并且用 tests/test_validation.js 拿同一批样例
 * 对照 Python 的实际输出（合成数据，不碰真实库）。
 *
 * 边界和 Python 的差异都写在各自的注释里，唯一的"故意不同"是错误类型：
 * Python 用 ValidationError/ConflictError/NotFoundError 三类异常，这里保留
 * 同名类，因为 index.js 只读 error.message，分类是为了让调用方查得到。
 */
(function(root, factory) {
    var api = factory(
        typeof module === "object" && module.exports ? require("./casefold.js") : root.AppCasefold
    );
    if (typeof module === "object" && module.exports) {
        module.exports = api;
    }
    if (root) {
        root.AppValidation = api;
    }
}(typeof window === "undefined" ? null : window, function(AppCasefold) {
    if (!AppCasefold) {
        throw new Error("validation.js 依赖 casefold.js，请确认它在前面加载");
    }

    // 与 database.py 顶部的常量一一对应。改任何一个都要两边一起改，
    // tests/test_validation.js 会拿 database.py 的当前值比对。
    var APP_ID = "what-should-we-eat";
    var SCHEMA_VERSION = 5;
    var SPOT_KINDS = ["shop", "canteen", "stall", "convenience", "meal_prep"];
    var DISH_RATINGS = ["good", "neutral", "bad", "unrated"];
    var MAX_FOOD_LENGTH = 40;
    var MAX_NOTE_LENGTH = 200;
    var MAX_IMPORT_ITEMS = 100000;
    var MAX_CHOICE_META_ITEMS = 20;
    var MIN_TIMESTAMP_YEAR = 1970;
    var MAX_TIMESTAMP_YEAR = 2100;
    var SNAPSHOT_LIMIT = 10;
    // v2/v3 把地点和类别都放在 tags 里。导入旧备份时只迁移这些已知地点；
    // 无法确认的标签保留为类别，避免凭空丢弃用户数据。
    var LEGACY_LOCATION_NAMES = [
        "梅园", "桂园", "珞珈门", "南二门", "枫园", "工学部", "街道口",
        "工学部菜市场", "广八路", "田园", "信部", "星湖园", "银泰",
        "东湖新村", "珈园", "未来城", "群光"
    ];

    // 首次启动可选项，同步自 Phase 4 整理的 v5 门店目录（2026-12-27）；不包含菜品与历史记录。
    var DEFAULT_CHOICE_DATA = [
        {"id":1,"name":"肯德基（梅园）","kind":"shop","parentId":null,"brand":"肯德基","aliases":["KFC"],"locations":["梅园"],"tags":[]},
        {"id":64,"name":"肯德基（珞珈门）","kind":"shop","parentId":null,"brand":"肯德基","aliases":["KFC"],"locations":["珞珈门"],"tags":[]},
        {"id":2,"name":"旺鸭旺烧腊饭","kind":"shop","parentId":null,"brand":null,"aliases":[],"locations":["南二门"],"tags":[]},
        {"id":3,"name":"麦当劳（枫园）","kind":"shop","parentId":null,"brand":"麦当劳","aliases":["McDonalds","金拱门"],"locations":["枫园"],"tags":[]},
        {"id":65,"name":"麦当劳（工学部）","kind":"shop","parentId":null,"brand":"麦当劳","aliases":["McDonalds","金拱门"],"locations":["工学部"],"tags":[]},
        {"id":66,"name":"麦当劳（街道口）","kind":"shop","parentId":null,"brand":"麦当劳","aliases":["McDonalds","金拱门"],"locations":["街道口"],"tags":[]},
        {"id":4,"name":"80卤味","kind":"shop","parentId":null,"brand":null,"aliases":["巴黎卤味"],"locations":["工学部菜市场"],"tags":["外卖"]},
        {"id":5,"name":"原汤牛肉粉","kind":"shop","parentId":null,"brand":null,"aliases":[],"locations":["广八路"],"tags":[]},
        {"id":6,"name":"工学部羊肉粉","kind":"shop","parentId":null,"brand":null,"aliases":[],"locations":["工学部"],"tags":[]},
        {"id":7,"name":"怪味面","kind":"shop","parentId":null,"brand":null,"aliases":[],"locations":["广八路"],"tags":[]},
        {"id":8,"name":"潮汕牛肉粿条（珞珈门）","kind":"shop","parentId":null,"brand":"潮汕牛肉粿条","aliases":[],"locations":["珞珈门"],"tags":[]},
        {"id":67,"name":"潮汕牛肉粿条（广八路）","kind":"shop","parentId":null,"brand":"潮汕牛肉粿条","aliases":[],"locations":["广八路"],"tags":[]},
        {"id":9,"name":"花头馄饨","kind":"shop","parentId":null,"brand":null,"aliases":[],"locations":["广八路"],"tags":[]},
        {"id":10,"name":"长沙小家常","kind":"shop","parentId":null,"brand":null,"aliases":[],"locations":["广八路"],"tags":[]},
        {"id":11,"name":"沙县小吃（田园）","kind":"shop","parentId":null,"brand":"沙县小吃","aliases":[],"locations":["田园"],"tags":[]},
        {"id":70,"name":"沙县小吃（信部）","kind":"shop","parentId":null,"brand":"沙县小吃","aliases":[],"locations":["信部"],"tags":[]},
        {"id":71,"name":"沙县小吃（广八路）","kind":"shop","parentId":null,"brand":"沙县小吃","aliases":[],"locations":["广八路"],"tags":[]},
        {"id":12,"name":"中百罗森","kind":"convenience","parentId":null,"brand":"中百罗森","aliases":["Lawson"],"locations":["梅园"],"tags":[]},
        {"id":13,"name":"重庆小面（工学部）","kind":"shop","parentId":null,"brand":"重庆小面","aliases":[],"locations":["工学部"],"tags":[]},
        {"id":68,"name":"重庆小面（星湖园）","kind":"stall","parentId":62,"brand":"重庆小面","aliases":[],"locations":["星湖园"],"tags":[]},
        {"id":14,"name":"山西刀削面","kind":"shop","parentId":null,"brand":null,"aliases":[],"locations":["珞珈门"],"tags":[]},
        {"id":15,"name":"喜家德水饺","kind":"shop","parentId":null,"brand":"喜家德水饺","aliases":[],"locations":["银泰"],"tags":[]},
        {"id":16,"name":"胖哥饺子馆","kind":"shop","parentId":null,"brand":null,"aliases":[],"locations":["东湖新村"],"tags":[]},
        {"id":17,"name":"碳锅鱼","kind":"shop","parentId":null,"brand":null,"aliases":[],"locations":["东湖新村"],"tags":[]},
        {"id":18,"name":"鸡公煲","kind":"shop","parentId":null,"brand":null,"aliases":[],"locations":["广八路"],"tags":[]},
        {"id":19,"name":"袁记云饺","kind":"shop","parentId":null,"brand":"袁记云饺","aliases":[],"locations":[],"tags":[]},
        {"id":20,"name":"氧气层","kind":"shop","parentId":null,"brand":null,"aliases":[],"locations":["梅园"],"tags":[]},
        {"id":21,"name":"饱嗝食集","kind":"shop","parentId":null,"brand":null,"aliases":["饱立来"],"locations":["梅园"],"tags":[]},
        {"id":22,"name":"周麻婆","kind":"shop","parentId":null,"brand":null,"aliases":[],"locations":["梅园"],"tags":[]},
        {"id":23,"name":"大志小厨","kind":"shop","parentId":null,"brand":null,"aliases":[],"locations":["工学部"],"tags":[]},
        {"id":24,"name":"顶屋咖喱","kind":"shop","parentId":null,"brand":null,"aliases":[],"locations":["东湖新村"],"tags":[]},
        {"id":25,"name":"周闪闪川菜馆","kind":"shop","parentId":null,"brand":null,"aliases":[],"locations":["街道口"],"tags":[]},
        {"id":26,"name":"汤师傅东北菜","kind":"shop","parentId":null,"brand":null,"aliases":[],"locations":["珞珈门"],"tags":[]},
        {"id":27,"name":"红牛餐厅","kind":"shop","parentId":null,"brand":null,"aliases":[],"locations":["广八路"],"tags":[]},
        {"id":28,"name":"兴兴餐馆","kind":"shop","parentId":null,"brand":null,"aliases":[],"locations":["广八路"],"tags":[]},
        {"id":29,"name":"舌尖大师","kind":"shop","parentId":null,"brand":null,"aliases":[],"locations":["广八路"],"tags":[]},
        {"id":30,"name":"香茵波克","kind":"shop","parentId":null,"brand":null,"aliases":[],"locations":["梅园"],"tags":["汉堡"]},
        {"id":31,"name":"杨姐烤肉拌饭","kind":"shop","parentId":null,"brand":null,"aliases":[],"locations":["东湖新村"],"tags":["外卖"]},
        {"id":32,"name":"营养液","kind":"meal_prep","parentId":null,"brand":null,"aliases":[],"locations":[],"tags":[]},
        {"id":33,"name":"铁板炒饭","kind":"shop","parentId":null,"brand":null,"aliases":[],"locations":[],"tags":[]},
        {"id":34,"name":"徐姐手擀面","kind":"shop","parentId":null,"brand":null,"aliases":[],"locations":["珞珈门"],"tags":[]},
        {"id":35,"name":"老乡鸡","kind":"stall","parentId":61,"brand":"老乡鸡","aliases":[],"locations":["珈园"],"tags":[]},
        {"id":36,"name":"711","kind":"convenience","parentId":null,"brand":"711","aliases":[],"locations":["梅园"],"tags":[]},
        {"id":37,"name":"赤牧","kind":"shop","parentId":null,"brand":null,"aliases":[],"locations":[],"tags":["自助餐"]},
        {"id":38,"name":"西厢饺子馆","kind":"shop","parentId":null,"brand":null,"aliases":[],"locations":["田园"],"tags":[]},
        {"id":39,"name":"肉包蛋","kind":"meal_prep","parentId":null,"brand":null,"aliases":[],"locations":[],"tags":[]},
        {"id":40,"name":"川味坊","kind":"shop","parentId":null,"brand":null,"aliases":[],"locations":["工学部"],"tags":[]},
        {"id":41,"name":"江西小炒","kind":"stall","parentId":63,"brand":null,"aliases":[],"locations":["信部"],"tags":[]},
        {"id":42,"name":"长白山料理","kind":"shop","parentId":null,"brand":null,"aliases":[],"locations":[],"tags":["韩餐"]},
        {"id":43,"name":"大同刀削面","kind":"stall","parentId":62,"brand":null,"aliases":[],"locations":["星湖园"],"tags":[]},
        {"id":44,"name":"心鲜水饺","kind":"stall","parentId":62,"brand":null,"aliases":[],"locations":["星湖园"],"tags":[]},
        {"id":46,"name":"塔斯汀","kind":"shop","parentId":null,"brand":"塔斯汀","aliases":[],"locations":[],"tags":["汉堡","外卖"]},
        {"id":47,"name":"寿司郎","kind":"shop","parentId":null,"brand":"寿司郎","aliases":[],"locations":["银泰"],"tags":[]},
        {"id":48,"name":"律食魔方（桂园）","kind":"stall","parentId":60,"brand":"律食魔方","aliases":[],"locations":["桂园"],"tags":[]},
        {"id":69,"name":"律食魔方（信部）","kind":"stall","parentId":63,"brand":"律食魔方","aliases":[],"locations":["信部"],"tags":[]},
        {"id":49,"name":"煎百味","kind":"stall","parentId":61,"brand":null,"aliases":[],"locations":["珈园"],"tags":[]},
        {"id":50,"name":"明洞山山葵烤肉","kind":"shop","parentId":null,"brand":null,"aliases":[],"locations":["银泰"],"tags":[]},
        {"id":51,"name":"大盘鸡","kind":"shop","parentId":null,"brand":null,"aliases":[],"locations":["广八路"],"tags":[]},
        {"id":52,"name":"椰子鸡","kind":"shop","parentId":null,"brand":null,"aliases":[],"locations":[],"tags":[]},
        {"id":53,"name":"猪肚鸡","kind":"shop","parentId":null,"brand":null,"aliases":[],"locations":[],"tags":[]},
        {"id":54,"name":"韩日馆","kind":"shop","parentId":null,"brand":null,"aliases":[],"locations":["珞珈门"],"tags":[]},
        {"id":55,"name":"妈妈餐馆","kind":"shop","parentId":null,"brand":null,"aliases":[],"locations":["东湖新村"],"tags":[]},
        {"id":56,"name":"双喜铁板烧","kind":"shop","parentId":null,"brand":null,"aliases":[],"locations":["东湖新村"],"tags":[]},
        {"id":57,"name":"云南米线","kind":"shop","parentId":null,"brand":null,"aliases":[],"locations":["未来城"],"tags":[]},
        {"id":58,"name":"滨寿司","kind":"shop","parentId":null,"brand":"滨寿司","aliases":[],"locations":["群光"],"tags":[]},
        {"id":59,"name":"梅园食堂","kind":"canteen","parentId":null,"brand":null,"aliases":[],"locations":["梅园"],"tags":[]},
        {"id":60,"name":"桂园食堂","kind":"canteen","parentId":null,"brand":null,"aliases":[],"locations":["桂园"],"tags":[]},
        {"id":61,"name":"珈园食堂","kind":"canteen","parentId":null,"brand":null,"aliases":[],"locations":["珈园"],"tags":[]},
        {"id":62,"name":"星湖园食堂","kind":"canteen","parentId":null,"brand":null,"aliases":[],"locations":["星湖园"],"tags":[]},
        {"id":63,"name":"信部食堂","kind":"canteen","parentId":null,"brand":null,"aliases":[],"locations":["信部"],"tags":[]}
    ];
    var DEFAULT_CHOICES = DEFAULT_CHOICE_DATA.map(function(choice) { return choice.name; });

    function ValidationError(message) {
        var error = Error.call(this, message);
        this.name = "ValidationError";
        this.message = message;
        this.stack = error.stack;
    }
    ValidationError.prototype = Object.create(Error.prototype);
    ValidationError.prototype.constructor = ValidationError;

    function ConflictError(message) {
        var error = Error.call(this, message);
        this.name = "ConflictError";
        this.message = message;
        this.stack = error.stack;
    }
    ConflictError.prototype = Object.create(Error.prototype);
    ConflictError.prototype.constructor = ConflictError;

    function NotFoundError(message) {
        var error = Error.call(this, message);
        this.name = "NotFoundError";
        this.message = message;
        this.stack = error.stack;
    }
    NotFoundError.prototype = Object.create(Error.prototype);
    NotFoundError.prototype.constructor = NotFoundError;

    // 先把字符串按码点拆开：length 数的是 UTF-16 单元，一个 emoji 会算成 2，
    // 和 Python 的 len()（码点数）对不上。
    function codePoints(value) {
        return Array.from(value);
    }

    /*
     * normalize_food 的移植。顺序和 Python 完全一致，不能调换：
     * 先 NFC（否则 "é" 的两种写法算两个候选项），再删不可见格式字符，
     * 再拒绝控制字符/代理字符，最后压空白、查长度。
     */
    function normalizeFood(value) {
        if (typeof value !== "string") {
            throw new ValidationError("食物名称必须是文本");
        }
        var normalized = value.normalize("NFC");
        normalized = codePoints(normalized).filter(function(char) {
            return !AppCasefold.isFormatCodePoint(char.codePointAt(0));
        }).join("");
        if (codePoints(normalized).some(function(char) {
            return AppCasefold.isForbiddenCodePoint(char.codePointAt(0));
        })) {
            throw new ValidationError("食物名称不能包含控制字符");
        }
        // 走到这里，Cf 已经删掉、Cc/Cs 已经拒绝，剩下的空白集合 JS 和 Python
        // 是一致的：两边唯一的差别（\ufeff 与 \x1c-\x1f、\x85）都已在上一步处理。
        normalized = normalized.replace(/\s+/g, " ").trim();
        if (!normalized) {
            throw new ValidationError("食物名称不能为空");
        }
        if (codePoints(normalized).length > MAX_FOOD_LENGTH) {
            throw new ValidationError("食物名称不能超过 " + MAX_FOOD_LENGTH + " 个字符");
        }
        return normalized;
    }

    /*
     * 去重键。SQLite 侧是 `str.casefold()`，浏览器没有等价 API，所以走
     * casefold.js 里的差异表。不能用 toLowerCase 顶替：`ß` 不会变成 `ss`，
     * 「Straße」和「STRASSE」在电脑上算重复、在手机上会变成两个候选项。
     */
    function foldedKey(value) {
        return AppCasefold.foldString(String(value));
    }

    function pad(value, width) {
        var text = String(value);
        while (text.length < width) {
            text = "0" + text;
        }
        return text;
    }

    function isLeapYear(year) {
        return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    }

    function daysInMonth(year, month) {
        return [31, isLeapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
    }

    /*
     * 扩展格式：`YYYY-MM-DD`，可接 `T` 或空格 + 时:分[:秒[.小数]]，再可接时区。
     * 秒级小数两种小数点都收（Python 的 fromisoformat 也收逗号），而且小数位
     * 可以是空的——`18:08:24.Z` 在 Python 里是合法的（按 0 毫秒算）。
     */
    var EXTENDED_PATTERN = new RegExp(
        "^(\\d{4})-(\\d{2})-(\\d{2})"
        + "(?:[T ](\\d{2})(?::(\\d{2})(?::(\\d{2})(?:[.,](\\d*))?)?)?"
        + "(Z|[+-]\\d{2}(?::?\\d{2})?(?::?\\d{2}(?:[.,]\\d+)?)?)?)?$"
    );
    // 紧凑格式：`YYYYMMDD`，可接 `T时:分:秒[.小数][时区]`。
    var BASIC_PATTERN = new RegExp(
        "^(\\d{4})(\\d{2})(\\d{2})"
        + "(?:[T ](\\d{2})(?::?(\\d{2})(?::?(\\d{2})(?:[.,](\\d*))?)?)?"
        + "(Z|[+-]\\d{2}(?::?\\d{2})?(?::?\\d{2}(?:[.,]\\d+)?)?)?)?$"
    );
    // ISO 周历：`YYYY-Www-D`，Python 的 fromisoformat 也认（按该周的周一算）。
    var WEEK_PATTERN = /^(\d{4})-?W(\d{2})-?(\d)$/;

    function parseOffset(text) {
        if (text === "Z") {
            return { ok: true, milliseconds: 0 };
        }
        var sign = text.charAt(0) === "-" ? -1 : 1;
        var body = text.slice(1);
        var digits = body.replace(/[:.,]/g, "");
        var hours = Number(digits.slice(0, 2) || "0");
        var minutes = Number(digits.slice(2, 4) || "0");
        var seconds = Number(digits.slice(4, 6) || "0");
        var fraction = digits.slice(6);
        if (hours > 23 || minutes > 59 || seconds > 59) {
            return { ok: false };
        }
        var milliseconds = ((hours * 60 + minutes) * 60 + seconds) * 1000;
        if (fraction) {
            milliseconds += Math.floor(Number("0." + fraction) * 1000);
        }
        // Python 的 timezone() 要求偏移严格小于 24 小时。
        if (milliseconds >= 86400000) {
            return { ok: false };
        }
        return { ok: true, milliseconds: sign * milliseconds };
    }

    /*
     * 把拆分出来的字段拼成 UTC 毫秒。没有时区的写法按本机时区解释——
     * 和 Python 的 `parsed.astimezone()` 一致（裸时间戳按本地时间算）。
     * 用 setFullYear/setUTCFullYear 而不是 Date 构造函数：构造函数把 0-99
     * 当成 19xx 年。
     */
    function assemble(fields, offsetMilliseconds) {
        var date = new Date(0);
        if (offsetMilliseconds === null) {
            date.setFullYear(fields.year, fields.month - 1, fields.day);
            date.setHours(fields.hour, fields.minute, fields.second, fields.millisecond);
        } else {
            date.setUTCFullYear(fields.year, fields.month - 1, fields.day);
            date.setUTCHours(fields.hour, fields.minute, fields.second, fields.millisecond);
        }
        return date.getTime() - (offsetMilliseconds || 0);
    }

    function fractionToMilliseconds(fraction) {
        return fraction ? Math.floor(Number("0." + fraction) * 1000) : 0;
    }

    /*
     * 解析出 UTC 毫秒；格式不认识返回 null（而不是抛错），让调用方决定
     * 是"用兜底值"还是"报错"。对应 Python 里 fromisoformat 的 ValueError。
     */
    function parseToUtcMs(raw) {
        var match = EXTENDED_PATTERN.exec(raw);
        var fields = null;
        var offsetText = null;
        if (match) {
            fields = {
                year: Number(match[1]),
                month: Number(match[2]),
                day: Number(match[3]),
                hour: Number(match[4] || "0"),
                minute: Number(match[5] || "0"),
                second: Number(match[6] || "0"),
                millisecond: fractionToMilliseconds(match[7])
            };
            offsetText = match[8] || null;
        } else {
            match = BASIC_PATTERN.exec(raw);
            if (match) {
                fields = {
                    year: Number(match[1]),
                    month: Number(match[2]),
                    day: Number(match[3]),
                    hour: Number(match[4] || "0"),
                    minute: Number(match[5] || "0"),
                    second: Number(match[6] || "0"),
                    millisecond: fractionToMilliseconds(match[7])
                };
                offsetText = match[8] || null;
            }
        }

        if (!fields) {
            var week = WEEK_PATTERN.exec(raw);
            if (!week) {
                return null;
            }
            var weekday = Number(week[3]);
            if (weekday < 1 || weekday > 7) {
                return null;
            }
            var weekYear = Number(week[1]);
            var weekNumber = Number(week[2]);
            if (weekYear < 1 || weekNumber < 1 || weekNumber > 53) {
                return null;
            }
            // ISO 周 1 是含 1 月 4 日的那一周，周一是它的第 1 天。
            var januaryFourth = new Date(0);
            januaryFourth.setFullYear(weekYear, 0, 4);
            januaryFourth.setHours(0, 0, 0, 0);
            var isoWeekday = januaryFourth.getDay() === 0 ? 7 : januaryFourth.getDay();
            januaryFourth.setDate(januaryFourth.getDate() - (isoWeekday - 1) + (weekNumber - 1) * 7 + (weekday - 1));
            // 周历只给出日期，日期靠 Date 归一化过（可能跨年），所以取回字段后
            // 继续走下面共用的年份校验，不能直接返回时间戳绕开 1970~2100 的检查。
            fields = {
                year: januaryFourth.getFullYear(),
                month: januaryFourth.getMonth() + 1,
                day: januaryFourth.getDate(),
                hour: 0,
                minute: 0,
                second: 0,
                millisecond: 0
            };
        }

        // Python 的 datetime 不接受 0 年；月、日、时、分、秒也各自有范围。
        if (fields.year < 1 || fields.month < 1 || fields.month > 12) {
            return null;
        }
        if (fields.day < 1 || fields.day > daysInMonth(fields.year, fields.month)) {
            return null;
        }
        if (fields.hour > 23 || fields.minute > 59 || fields.second > 59) {
            return null;
        }

        var offsetMilliseconds = null;
        if (offsetText) {
            var offset = parseOffset(offsetText);
            if (!offset.ok) {
                return null;
            }
            offsetMilliseconds = offset.milliseconds;
        }

        var epoch = assemble(fields, offsetMilliseconds);
        return isFinite(epoch) ? epoch : null;
    }

    function formatUtcMilliseconds(epoch) {
        // 年份已经限定在 1970~2100，toISOString 一定是 4 位年 + 3 位毫秒。
        return new Date(epoch).toISOString();
    }

    /*
     * parse_timestamp 的移植。`fallback` 的语义要照抄：
     * 只有"格式不认识"才用兜底值；年份越界（Python 里是会抛 OverflowError 的
     * 那类时间）必须报错，不能被兜底值悄悄盖过去。
     */
    function parseTimestamp(value, fallback) {
        var hasFallback = fallback !== undefined && fallback !== null;
        if (typeof value !== "string" || !value.trim()) {
            if (hasFallback) {
                return fallback;
            }
            throw new ValidationError("选择时间无效");
        }

        var epoch = parseToUtcMs(value.trim());
        if (epoch === null) {
            if (hasFallback) {
                return fallback;
            }
            throw new ValidationError("选择时间无效");
        }

        // 先换算成 UTC 再看年份：否则 "1970-01-01T00:00:00+14:00" 会以 1969 年
        // 落库，导出的备份再导入时又会被自己的校验拒绝。
        var utc = new Date(epoch);
        var utcYear = utc.getUTCFullYear();
        // Python 的 datetime 只到 9999 年、不早于 1 年，换算越界时 astimezone()
        // 直接抛 OverflowError。JS 的 Date 能表示到 27 万年，所以这里要自己判：
        // 分成"根本表示不了"和"在范围内但太极端"两种说法，用户看到的和电脑版一致。
        if (utcYear < 1 || utcYear > 9999) {
            throw new ValidationError("选择时间超出允许范围");
        }
        if (utcYear < MIN_TIMESTAMP_YEAR || utcYear > MAX_TIMESTAMP_YEAR) {
            throw new ValidationError(
                "选择时间必须在 " + MIN_TIMESTAMP_YEAR + " 至 " + MAX_TIMESTAMP_YEAR + " 年之间"
            );
        }
        return formatUtcMilliseconds(epoch);
    }

    function utcNow() {
        // 和 Python 的 utc_now() 一样是毫秒精度 + "Z" 后缀。
        return new Date().toISOString();
    }

    // 和 Python 的 uuid4().hex 一样是 32 位十六进制，不需要连字符。
    function createHistoryId() {
        var bytes = new Uint8Array(16);
        if (typeof crypto !== "undefined" && crypto && typeof crypto.getRandomValues === "function") {
            crypto.getRandomValues(bytes);
        } else {
            for (var index = 0; index < bytes.length; index += 1) {
                bytes[index] = Math.floor(Math.random() * 256);
            }
        }
        var hex = "";
        for (var cursor = 0; cursor < bytes.length; cursor += 1) {
            hex += pad(bytes[cursor].toString(16), 2);
        }
        return hex;
    }

    /*
     * normalize_history_item 的移植。`allowString` 对应旧的纯字符串历史，
     * 只有浏览器旧数据迁移才用得上。
     */
    function normalizeHistoryItem(item, options) {
        var settings = options || {};
        if (typeof item === "string" && settings.allowString) {
            return {
                id: createHistoryId(),
                food: normalizeFood(item),
                selectedAt: settings.fallbackTime || utcNow()
            };
        }

        if (typeof item !== "object" || item === null || Array.isArray(item)) {
            throw new ValidationError("历史记录格式无效");
        }

        var food = normalizeFood(item.food);
        var itemId = item.id;
        if (itemId === undefined || itemId === null || String(itemId).trim() === "") {
            itemId = createHistoryId();
        } else {
            itemId = String(itemId).trim();
            if (itemId.length > 200) {
                throw new ValidationError("历史记录 ID 无效");
            }
        }

        var selectedAt = item.selectedAt === undefined ? item.selected_at : item.selectedAt;
        return {
            id: itemId,
            food: food,
            selectedAt: parseTimestamp(selectedAt, settings.fallbackTime)
        };
    }

    /*
     * 时间戳 -> 本地日历日的天序号（用 UTC 构造的"纯日期"做减法，
     * 差值就是整天数，不受夏令时影响）。
     * 解析不了返回 null，调用方按各自的规则处理。
     */
    function localDayIndex(epoch) {
        var date = new Date(epoch);
        return Math.floor(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86400000);
    }

    function todayDayIndex() {
        return localDayIndex(Date.now());
    }

    // 时间戳能不能被解释。对应 Python 的 is_parseable_timestamp。
    function isParseableTimestamp(timestamp) {
        var epoch = typeof timestamp === "number" ? timestamp : parseValue(timestamp);
        return epoch !== null && isFinite(epoch);
    }

    // 宽松解析：只关心"能不能读出本地日期"，不关心年份范围。
    function parseValue(timestamp) {
        if (typeof timestamp !== "string" || !timestamp.trim()) {
            return null;
        }
        return parseToUtcMs(timestamp.trim());
    }

    /*
     * 今天及更早的可解析历史记录均可编辑（已取消 5 天编辑锁）。
     * 时间戳损坏或落在未来的记录仍不可编辑（但可删除，见下）。
     */
    function isEditableTimestamp(timestamp) {
        var epoch = parseValue(timestamp);
        if (epoch === null) {
            return false;
        }
        return localDayIndex(epoch) <= todayDayIndex();
    }

    /*
     * 所有历史记录均可删除（含历史久远、时间戳损坏或落在未来的记录）。
     */
    function isDeletableTimestamp() {
        return true;
    }

    /*
     * _clean_meta_values 的移植：清洗备份里的 aliases/locations/tags，
     * 返回 {values, invalid, duplicate}。超过上限的条目计入无效数：
     * 它们会被静默丢弃，用户至少在预览里看得到。
     */
    function cleanMetaValues(rawValues, key) {
        var values = [];
        var seen = Object.create(null);
        var invalid = 0;
        var duplicate = 0;
        if (rawValues === undefined || rawValues === null) {
            return { values: values, invalid: invalid, duplicate: duplicate };
        }
        if (!Array.isArray(rawValues)) {
            return { values: values, invalid: 1, duplicate: duplicate };
        }
        rawValues.forEach(function(item) {
            var rawValue = item !== null && typeof item === "object" && !Array.isArray(item)
                ? item[key]
                : item;
            var value;
            try {
                value = normalizeFood(rawValue);
            } catch (error) {
                if (!(error instanceof ValidationError)) {
                    throw error;
                }
                invalid += 1;
                return;
            }
            var valueKey = foldedKey(value);
            if (Object.prototype.hasOwnProperty.call(seen, valueKey)) {
                duplicate += 1;
                return;
            }
            if (values.length >= MAX_CHOICE_META_ITEMS) {
                invalid += 1;
                return;
            }
            seen[valueKey] = true;
            values.push(value);
        });
        return { values: values, invalid: invalid, duplicate: duplicate };
    }

    function isPlainObject(value) {
        return typeof value === "object" && value !== null && !Array.isArray(value);
    }

    /*
     * _prepare_import 的移植：把一份备份清洗成可写入的数据 + 预览摘要。
     * 摘要里的 choiceCount 等六个字段就是 index.js 的导入预览读的那几个。
     */
    function validPositiveId(id) {
        return Number.isSafeInteger(id) && id > 0 && id < Number.MAX_SAFE_INTEGER;
    }

    function normalizeBrand(value) {
        if (value === null) {
            return null;
        }
        if (typeof value !== "string") {
            throw new ValidationError("品牌名称必须是文本或空值");
        }
        return normalizeFood(value);
    }

    function normalizeNote(value) {
        if (typeof value !== "string" || codePoints(value).length > MAX_NOTE_LENGTH) {
            throw new ValidationError("备注须为 " + MAX_NOTE_LENGTH + " 字以内的文字");
        }
        return value;
    }

    function normalizeDish(item, options) {
        var settings = options || {};
        var allowedRatings = settings.legacyV4 ? ["good", "bad"] : DISH_RATINGS;
        if (!isPlainObject(item) || !allowedRatings.includes(item.rating)) {
            throw new ValidationError(settings.legacyV4 ? "请选择好吃或不好吃" : "菜品评价无效");
        }
        if (typeof item.comment !== "string" || codePoints(item.comment).length > 200) {
            throw new ValidationError("评价须为 200 字以内的文字");
        }
        var archived = false;
        if (settings.strictArchived) {
            if (typeof item.archived !== "boolean") {
                throw new ValidationError("菜品归档状态无效");
            }
            archived = item.archived;
        } else if (item.archived !== undefined) {
            if (typeof item.archived !== "boolean") {
                throw new ValidationError("菜品归档状态无效");
            }
            archived = item.archived;
        }
        return { name: normalizeFood(item.name), rating: item.rating, comment: item.comment, archived: archived };
    }

    function normalizeVisitItem(item, validDishIds) {
        if (!isPlainObject(item)) {
            throw new ValidationError("备份中用餐菜品格式无效");
        }
        var name = normalizeFood(item.name);
        if (item.dishId !== null) {
            if (!validPositiveId(item.dishId) || !validDishIds || !validDishIds.has(item.dishId)) {
                throw new ValidationError("备份中用餐菜品关联无效或跨店引用");
            }
        }
        return { dishId: item.dishId, name: name };
    }

    function validateParentLinks(shops) {
        var byId = new Map();
        shops.forEach(function(shop) {
            byId.set(shop.id, shop);
        });
        shops.forEach(function(shop) {
            if (shop.parentId === null) {
                return;
            }
            if (!validPositiveId(shop.parentId) || !byId.has(shop.parentId)) {
                throw new ValidationError("备份中店铺父级引用无效");
            }
            if (shop.parentId === shop.id) {
                throw new ValidationError("备份中店铺父级不能引用自身");
            }
        });
        shops.forEach(function(shop) {
            var visited = new Set([shop.id]);
            var cursor = shop.parentId;
            while (cursor !== null) {
                if (visited.has(cursor)) {
                    throw new ValidationError("备份中店铺父级存在循环引用");
                }
                visited.add(cursor);
                cursor = byId.get(cursor).parentId;
            }
        });
    }

    function isLegacyLocation(value) {
        var key = foldedKey(value);
        return LEGACY_LOCATION_NAMES.some(function(name) {
            return foldedKey(name) === key;
        });
    }

    function splitLegacyTags(values) {
        var result = { locations: [], tags: [] };
        values.forEach(function(value) {
            if (typeof value === "string" && isLegacyLocation(value)) {
                result.locations.push(value);
            } else {
                result.tags.push(value);
            }
        });
        return result;
    }

    function migrateLegacyVisit(row, shopById, migrationWarnings) {
        if (row.shopId === null) {
            return { spotNameSnapshot: row.food, items: [], note: "" };
        }
        var shop = shopById.get(row.shopId);
        if (foldedKey(row.food) === foldedKey(shop.name)) {
            return { spotNameSnapshot: shop.name, items: [], note: "" };
        }
        var foodKey = foldedKey(row.food);
        var matchedDish = shop.dishes.find(function(dish) {
            return foldedKey(dish.name) === foodKey;
        });
        if (matchedDish) {
            return {
                spotNameSnapshot: shop.name,
                items: [{ dishId: matchedDish.id, name: row.food }],
                note: ""
            };
        }
        migrationWarnings.push(
            "历史记录「" + row.food + "」（ID " + row.id + "）未在「" + shop.name + "」菜品列表中找到同名菜品，已按临时菜品保留"
        );
        return {
            spotNameSnapshot: shop.name,
            items: [{ dishId: null, name: row.food }],
            note: ""
        };
    }

    // v5 按完整契约校验，含 kind / parentId 引用完整性 / brand / archived / visit.items / note。
    function prepareV5(payload) {
        function check(ok, field) {
            if (!ok) throw new ValidationError("备份中" + field + "无效或重复");
        }
        check(Array.isArray(payload.shops) && Array.isArray(payload.history), "店铺或历史");
        check(typeof payload.exportedAt === "string", "导出时间");
        parseTimestamp(payload.exportedAt);
        check(payload.shops.length <= MAX_IMPORT_ITEMS && payload.history.length <= MAX_IMPORT_ITEMS, "记录数");
        const ids = new Set();
        const positions = new Set();
        let dishCount = 0;
        let commentCount = 0;
        const choices = payload.shops.map(shop => {
            check(isPlainObject(shop) && validPositiveId(shop.id) && !ids.has(shop.id), "店铺 ID");
            ids.add(shop.id);
            check(Number.isSafeInteger(shop.position) && shop.position >= 0 &&
                shop.position < Number.MAX_SAFE_INTEGER && !positions.has(shop.position), "店铺顺序");
            positions.add(shop.position);
            check(SPOT_KINDS.includes(shop.kind), "店铺类型");
            check(shop.parentId === null || validPositiveId(shop.parentId), "店铺父级引用");
            const brand = normalizeBrand(shop.brand);
            check(typeof shop.archived === "boolean", "店铺归档状态");
            for (const field of ["aliases", "locations", "tags", "dishes"]) {
                check(Array.isArray(shop[field]), field);
            }
            check([...shop.aliases, ...shop.locations, ...shop.tags].every(value => typeof value === "string"), "别名、地点或标签");
            const dishIds = new Set();
            const names = new Set();
            const dishes = shop.dishes.map(item => {
                const dish = normalizeDish(item, { strictArchived: true });
                const key = foldedKey(dish.name);
                check(validPositiveId(item.id) && !dishIds.has(item.id) && !names.has(key), "菜品");
                dishIds.add(item.id);
                names.add(key);
                dishCount++;
                if (dish.comment) commentCount++;
                return { id: item.id, ...dish };
            });
            return { ...shop, kind: shop.kind, parentId: shop.parentId, brand, archived: shop.archived, dishes };
        });
        validateParentLinks(choices);
        const dishIdsByShop = new Map(choices.map(shop => [shop.id, new Set(shop.dishes.map(dish => dish.id))]));
        const normalizedVisits = payload.history.map(row => {
            check(isPlainObject(row) && typeof row.id === "string" && row.id.trim() &&
                typeof row.selectedAt === "string" && (row.shopId === null || ids.has(row.shopId)), "历史记录或店铺关联");
            check(typeof row.spotNameSnapshot === "string", "历史店铺快照");
            const spotNameSnapshot = row.spotNameSnapshot === "" ? "" : normalizeFood(row.spotNameSnapshot);
            check(Array.isArray(row.items), "用餐菜品列表");
            const validDishIds = row.shopId === null ? null : dishIdsByShop.get(row.shopId);
            const items = row.items.map(item => normalizeVisitItem(item, validDishIds));
            if (items.length === 0 && !spotNameSnapshot) {
                throw new ValidationError("备份中历史记录缺少店铺或菜品名称");
            }
            const note = normalizeNote(row.note);
            const food = items.length > 0 ? items[0].name : spotNameSnapshot;
            return {
                id: row.id,
                selectedAt: row.selectedAt,
                shopId: row.shopId,
                spotNameSnapshot,
                items,
                note,
                food
            };
        });
        const result = prepareRows(choices, normalizedVisits, false);
        check(!result.summary.invalidCount && !result.summary.duplicateCount, "店铺、别名、地点、标签或历史");
        result.data.choices.forEach((entry, i) => {
            const { id, position, kind, parentId, brand, archived, dishes } = choices[i];
            Object.assign(entry, { id, position, kind, parentId, brand, archived, dishes });
        });
        result.data.history.forEach((row, i) => {
            const visit = normalizedVisits[i];
            Object.assign(row, {
                shopId: visit.shopId,
                spotNameSnapshot: visit.spotNameSnapshot,
                items: visit.items,
                note: visit.note
            });
        });
        Object.assign(result.summary, { dishCount, commentCount, migrationWarnings: [] });
        return result;
    }

    // v4 按完整备份校验，再保守升级为 v5 结构（不猜 kind / parentId / brand，不丢未匹配菜品）。
    function prepareV4(payload) {
        function check(ok, field) {
            if (!ok) throw new ValidationError("备份中" + field + "无效或重复");
        }
        check(Array.isArray(payload.shops) && Array.isArray(payload.history), "店铺或历史");
        check(typeof payload.exportedAt === "string", "导出时间");
        parseTimestamp(payload.exportedAt);
        check(payload.shops.length <= MAX_IMPORT_ITEMS && payload.history.length <= MAX_IMPORT_ITEMS, "记录数");
        const ids = new Set();
        const positions = new Set();
        let dishCount = 0;
        let commentCount = 0;
        const choices = payload.shops.map(shop => {
            check(isPlainObject(shop) && validPositiveId(shop.id) && !ids.has(shop.id), "店铺 ID");
            ids.add(shop.id);
            check(Number.isSafeInteger(shop.position) && shop.position >= 0 &&
                shop.position < Number.MAX_SAFE_INTEGER && !positions.has(shop.position), "店铺顺序");
            positions.add(shop.position);
            for (const field of ["aliases", "locations", "tags", "dishes"]) {
                check(Array.isArray(shop[field]), field);
            }
            check([...shop.aliases, ...shop.locations, ...shop.tags].every(value => typeof value === "string"), "别名、地点或标签");
            const dishIds = new Set();
            const names = new Set();
            const dishes = shop.dishes.map(item => {
                const dish = normalizeDish(item, { legacyV4: true });
                const key = foldedKey(dish.name);
                check(validPositiveId(item.id) && !dishIds.has(item.id) && !names.has(key), "菜品");
                dishIds.add(item.id);
                names.add(key);
                dishCount++;
                if (dish.comment) commentCount++;
                return { id: item.id, ...dish };
            });
            return { ...shop, dishes };
        });
        for (const row of payload.history) {
            check(isPlainObject(row) && typeof row.id === "string" && row.id.trim() &&
                typeof row.selectedAt === "string" && (row.shopId === null || ids.has(row.shopId)), "历史记录或店铺关联");
        }
        const result = prepareRows(choices, payload.history, false);
        check(!result.summary.invalidCount && !result.summary.duplicateCount, "店铺、别名、地点、标签或历史");
        const shopById = new Map();
        result.data.choices.forEach((entry, i) => {
            const { id, position, dishes } = choices[i];
            Object.assign(entry, {
                id,
                position,
                kind: "shop",
                parentId: null,
                brand: null,
                archived: false,
                dishes
            });
            shopById.set(id, entry);
        });
        const migrationWarnings = [];
        result.data.history.forEach((row, i) => {
            row.shopId = payload.history[i].shopId;
            Object.assign(row, migrateLegacyVisit(row, shopById, migrationWarnings));
        });
        Object.assign(result.summary, { dishCount, commentCount, migrationWarnings });
        return result;
    }

    function prepareV3(payload) {
        function check(ok, field) {
            if (!ok) throw new ValidationError("备份中" + field + "无效或重复");
        }
        check(Array.isArray(payload.shops), "店铺");
        const shops = payload.shops.map(function(shop) {
            check(isPlainObject(shop) && Array.isArray(shop.tags), "标签");
            const split = splitLegacyTags(shop.tags);
            return { ...shop, locations: split.locations, tags: split.tags };
        });
        return prepareV4({ ...payload, schemaVersion: 4, shops });
    }

    function prepareImport(payload) {
        if (!isPlainObject(payload)) {
            throw new ValidationError("备份文件必须是 JSON 对象");
        }
        if (payload.app !== APP_ID) {
            throw new ValidationError("不是本应用的备份文件");
        }
        if (payload.schemaVersion === SCHEMA_VERSION) return prepareV5(payload);
        if (payload.schemaVersion === 4) return prepareV4(payload);
        if (payload.schemaVersion === 3) return prepareV3(payload);
        if (payload.schemaVersion !== 2) {
            throw new ValidationError("不支持的备份版本");
        }

        const result = prepareRows(payload.choices, payload.history, true);
        result.data.choices.forEach(entry => {
            Object.assign(entry, {
                kind: "shop",
                parentId: null,
                brand: null,
                archived: false,
                dishes: []
            });
        });
        result.data.history.forEach(row => {
            Object.assign(row, {
                spotNameSnapshot: row.food,
                items: [],
                note: ""
            });
        });
        result.summary.migrationWarnings = [];
        return result;
    }

    function prepareRows(rawChoices, rawHistory, legacy) {
        if (!Array.isArray(rawChoices) || !Array.isArray(rawHistory)) {
            throw new ValidationError("备份必须包含 choices 和 history 数组");
        }
        if (rawChoices.length > MAX_IMPORT_ITEMS || rawHistory.length > MAX_IMPORT_ITEMS) {
            throw new ValidationError("备份记录数量超出限制");
        }

        var validChoices = [];
        var choiceKeys = Object.create(null);
        var invalidCount = 0;
        var duplicateCount = 0;
        rawChoices.forEach(function(item) {
            var rawName = isPlainObject(item) ? item.name : item;
            var name;
            try {
                name = normalizeFood(rawName);
            } catch (error) {
                if (!(error instanceof ValidationError)) {
                    throw error;
                }
                invalidCount += 1;
                return;
            }
            var key = foldedKey(name);
            if (Object.prototype.hasOwnProperty.call(choiceKeys, key)) {
                duplicateCount += 1;
                return;
            }
            choiceKeys[key] = true;
            var rawAliases = isPlainObject(item) ? item.aliases : undefined;
            var rawTags = isPlainObject(item) ? item.tags : undefined;
            var rawLocations = isPlainObject(item) ? item.locations : undefined;
            if (legacy) {
                var split = splitLegacyTags(Array.isArray(rawTags) ? rawTags : []);
                if (rawLocations === undefined) rawLocations = split.locations;
                rawTags = Array.isArray(rawTags) || rawTags == null ? split.tags : rawTags;
            }
            var aliases = cleanMetaValues(rawAliases, "alias");
            var locations = cleanMetaValues(rawLocations, "location");
            var tags = cleanMetaValues(rawTags, "tag");
            invalidCount += aliases.invalid + locations.invalid + tags.invalid;
            duplicateCount += aliases.duplicate + locations.duplicate + tags.duplicate;
            validChoices.push({ name: name, aliases: aliases.values, locations: locations.values, tags: tags.values });
        });

        var validHistory = [];
        var historyIds = Object.create(null);
        rawHistory.forEach(function(item) {
            var record;
            try {
                record = normalizeHistoryItem(item);
            } catch (error) {
                if (!(error instanceof ValidationError)) {
                    throw error;
                }
                invalidCount += 1;
                return;
            }
            if (Object.prototype.hasOwnProperty.call(historyIds, record.id)) {
                duplicateCount += 1;
                return;
            }
            historyIds[record.id] = true;
            validHistory.push(record);
        });

        if ((rawChoices.length > 0 || rawHistory.length > 0)
            && validChoices.length === 0 && validHistory.length === 0) {
            throw new ValidationError("备份中没有可导入的有效数据");
        }

        var aliasCount = 0;
        var locationCount = 0;
        var tagCount = 0;
        validChoices.forEach(function(entry) {
            aliasCount += entry.aliases.length;
            locationCount += entry.locations.length;
            tagCount += entry.tags.length;
        });

        return {
            data: { choices: validChoices, history: validHistory },
            summary: {
                choiceCount: validChoices.length,
                historyCount: validHistory.length,
                aliasCount: aliasCount,
                locationCount: locationCount,
                tagCount: tagCount,
                invalidCount: invalidCount,
                duplicateCount: duplicateCount
            }
        };
    }

    /*
     * preview_import 里需要看现有数据的那两个数字。
     *
     * existingChoiceKeys: 现有候选项的去重键集合（foldedKey(normalizeFood(name))）
     * existingHistory:    {id: [food, selectedAt]}，用于判断 ID 冲突
     *
     * "冲突"只算 id 相同但内容不同的：id 相同且内容相同的重复导入属于幂等重放，
     * 报成冲突会让用户以为出了问题。
     */
    function summarizeAgainstExisting(summary, cleaned, existingChoiceKeys, existingHistory) {
        var choiceKeys = existingChoiceKeys || {};
        var historyMap = existingHistory || {};
        var existingChoiceCount = 0;
        var historyIdConflictCount = 0;

        cleaned.choices.forEach(function(entry) {
            if (Object.prototype.hasOwnProperty.call(choiceKeys, foldedKey(entry.name))) {
                existingChoiceCount += 1;
            }
        });
        cleaned.history.forEach(function(record) {
            if (!Object.prototype.hasOwnProperty.call(historyMap, record.id)) {
                return;
            }
            var existing = historyMap[record.id];
            if (existing[0] !== record.food || existing[1] !== record.selectedAt) {
                historyIdConflictCount += 1;
            }
        });

        var result = {};
        Object.keys(summary).forEach(function(key) {
            result[key] = summary[key];
        });
        result.existingChoiceCount = existingChoiceCount;
        result.historyIdConflictCount = historyIdConflictCount;
        return result;
    }

    function buildExportPayload(choices, history, exportedAt) {
        return {
            app: APP_ID,
            schemaVersion: SCHEMA_VERSION,
            exportedAt: exportedAt || utcNow(),
            shops: choices.map(function(choice) {
                return {
                    id: choice.id,
                    position: choice.position,
                    name: choice.name,
                    kind: SPOT_KINDS.includes(choice.kind) ? choice.kind : "shop",
                    locations: (choice.locations || []).map(function(item) {
                        return typeof item === "string" ? item : item.location;
                    }),
                    parentId: choice.parentId === undefined ? null : choice.parentId,
                    brand: choice.brand === undefined ? null : choice.brand,
                    aliases: choice.aliases.map(function(item) {
                        return typeof item === "string" ? item : item.alias;
                    }),
                    tags: choice.tags.map(function(item) {
                        return typeof item === "string" ? item : item.tag;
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
            }),
            history: history.map(function(record) {
                var items = Array.isArray(record.items)
                    ? record.items.map(function(item) {
                        return { dishId: item.dishId === undefined ? null : item.dishId, name: item.name };
                    })
                    : [];
                var spotNameSnapshot = typeof record.spotNameSnapshot === "string"
                    ? record.spotNameSnapshot
                    : (items.length > 0 ? "" : String(record.food === undefined ? "" : record.food));
                return {
                    id: record.id,
                    selectedAt: record.selectedAt,
                    shopId: record.shopId === undefined ? null : record.shopId,
                    spotNameSnapshot: spotNameSnapshot,
                    items: items,
                    note: typeof record.note === "string" ? record.note : ""
                };
            })
        };
    }

    return {
        APP_ID: APP_ID,
        SCHEMA_VERSION: SCHEMA_VERSION,
        SPOT_KINDS: SPOT_KINDS,
        DISH_RATINGS: DISH_RATINGS,
        MAX_FOOD_LENGTH: MAX_FOOD_LENGTH,
        MAX_NOTE_LENGTH: MAX_NOTE_LENGTH,
        MAX_IMPORT_ITEMS: MAX_IMPORT_ITEMS,
        MAX_CHOICE_META_ITEMS: MAX_CHOICE_META_ITEMS,
        MIN_TIMESTAMP_YEAR: MIN_TIMESTAMP_YEAR,
        MAX_TIMESTAMP_YEAR: MAX_TIMESTAMP_YEAR,
        SNAPSHOT_LIMIT: SNAPSHOT_LIMIT,
        DEFAULT_CHOICES: DEFAULT_CHOICES,
        DEFAULT_CHOICE_DATA: DEFAULT_CHOICE_DATA,
        ValidationError: ValidationError,
        ConflictError: ConflictError,
        NotFoundError: NotFoundError,
        normalizeBrand: normalizeBrand,
        normalizeNote: normalizeNote,
        normalizeDish: normalizeDish,
        normalizeVisitItem: normalizeVisitItem,
        validateParentLinks: validateParentLinks,
        normalizeFood: normalizeFood,
        foldedKey: foldedKey,
        isLegacyLocation: isLegacyLocation,
        parseTimestamp: parseTimestamp,
        utcNow: utcNow,
        createHistoryId: createHistoryId,
        normalizeHistoryItem: normalizeHistoryItem,
        localDayIndex: localDayIndex,
        isParseableTimestamp: isParseableTimestamp,
        isEditableTimestamp: isEditableTimestamp,
        isDeletableTimestamp: isDeletableTimestamp,
        cleanMetaValues: cleanMetaValues,
        prepareImport: prepareImport,
        summarizeAgainstExisting: summarizeAgainstExisting,
        buildExportPayload: buildExportPayload
    };
}));
