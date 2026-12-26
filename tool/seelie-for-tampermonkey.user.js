// ==UserScript==
// @name         Seelie背包物品同步
// @namespace    http://seelie.me/
// @version      2.0
// @description  通过 AyakaSync 原始API获取背包与角色数据，在脚本内完成「米游社数字id -> seelie key/tier」映射后写入 localStorage；支持多UID配置、一次性导入所有账号、每次浏览器会话自动同步物品与角色天赋。
// @author       Patrick-Ze
// @match        https://seelie.me/*
// @homepageURL  https://github.com/Patrick-Ze/AyakaSync
// @grant        GM_xmlhttpRequest
// @grant        GM_addStyle
// @run-at       document-idle
// ==/UserScript==

// v2.0 说明：
// - 物品改用原始API /inventory/raw/{uid}（返回米游社素材id的 [{id, num, lack_num}]），
//   映射不再依赖服务端 metadata，而是在脚本内从 seelie 页面运行时目录解析
//   （document.querySelector('#app')._vnode.component.data.items）。
//   该「页面运行时目录反查数字id」的做法参考自 https://github.com/KeyPJ/seelieEx
//   （src/adapters/items.ts 的 getItemsFromPage/findItemMatch 与 genshin/hoyo.ts）。
// - 新增角色/天赋同步：/characters/raw/{uid}（米游社原始角色格式），按 seelieEx
//   genshin/seelie.ts 的合并语义（current 取接口值、goal/cons 只增不减）写入 `${account}-goals`。

(function() {
    'use strict';

    // ====================================================================
    // 1. 配置
    // ====================================================================

    // AyakaSync 服务地址
    const API_BASE_URL = 'http://127.0.0.1:20928';

    // UID 到 localStorage 键名的映射表。每次点击按钮将导入所有配置的 UID。
    const UID_CONFIG = {
        "100000001": ["main"],
        "100000002": ["account-2"]
    };

    // 按钮 ID
    const BUTTON_ID = 'seelie-api-importer-btn';

    // 当前浏览器会话是否已同步的标记键
    const SESSION_SYNC_KEY = 'seelie_imported_session';

    // 重载延迟时间 (毫秒)
    const RELOAD_DELAY_MS = 1000;

    // 米游社素材 id 特例映射（优先于页面 items 目录，与 seelieEx 的 GI_SPECIAL 一致）
    const GI_SPECIAL = {
        202:    {type: "mora",   item: "mora",   tier: 0},
        104003: {type: "xp",     item: "xp",     tier: 0},
        104013: {type: "wep_xp", item: "wep_xp", tier: 0},
    };

    // seelie 角色/武器突破档位表（与 seelieEx genshin/seelie.ts characterStatusList 一致）
    const CHARACTER_STATUS_LIST = [
        {level: 1,  asc: 0, text: "1"},
        {level: 20, asc: 0, text: "20"},
        {level: 20, asc: 1, text: "20 A"},
        {level: 40, asc: 1, text: "40"},
        {level: 40, asc: 2, text: "40 A"},
        {level: 50, asc: 2, text: "50"},
        {level: 50, asc: 3, text: "50 A"},
        {level: 60, asc: 3, text: "60"},
        {level: 60, asc: 4, text: "60 A"},
        {level: 70, asc: 4, text: "70"},
        {level: 70, asc: 5, text: "70 A"},
        {level: 80, asc: 5, text: "80"},
        {level: 80, asc: 6, text: "80 A"},
        {level: 90, asc: 6, text: "90"},
    ];

    const TALENT_KEYS = ["normal", "skill", "burst"];

    // ====================================================================
    // 2. CSS 样式 (确保按钮在左上角悬浮)
    // ====================================================================
    GM_addStyle(`
        #${BUTTON_ID} {
            position: fixed;
            top: 16px;
            left: 60px;
            z-index: 9999;
            background-color: #3b82f6; /* 蓝色背景 */
            color: white;
            padding: 10px 15px;
            border: none;
            border-radius: 8px;
            cursor: pointer;
            box-shadow: 0 4px 6px rgba(0, 0, 0, 0.1);
            transition: background-color 0.3s, transform 0.1s;
            font-weight: bold;
            font-size: 14px;
            /* 确保文本能够显示当前状态 */
            min-width: 150px;
            text-align: center;
        }
        #${BUTTON_ID}:hover {
            background-color: #2563eb;
            transform: translateY(-1px);
        }
        #${BUTTON_ID}.loading {
            background-color: #f59e0b; /* 加载中颜色 */
            pointer-events: none;
        }
        #${BUTTON_ID}.success {
            background-color: #10b981; /* 成功颜色 */
        }
        #${BUTTON_ID}.error {
            background-color: #ef4444; /* 错误颜色 */
        }
    `);

    // ====================================================================
    // 3. seelie 页面运行时目录读取（参考 https://github.com/KeyPJ/seelieEx）
    // ====================================================================

    /**
     * 读取 seelie 根 Vue 实例 data（挂在 #app._vnode.component.data 上）。
     * seelie.me 把角色/武器/物品目录都挂在这里，永远跟随站点最新版本。
     */
    function getSeelieRuntimeData() {
        try {
            const app = document.querySelector('#app');
            const data = app && app._vnode && app._vnode.component && app._vnode.component.data;
            return (data && typeof data === 'object') ? data : null;
        } catch (e) {
            return null;
        }
    }

    /** 目录可能晚于 document-idle 挂载，轮询等待（约 6s 上限） */
    function waitForRuntimeData(retries = 20, interval = 300) {
        return new Promise((resolve) => {
            const tick = (left) => {
                const data = getSeelieRuntimeData();
                if (data && data.items) {
                    resolve(data);
                } else if (left > 0) {
                    setTimeout(() => tick(left - 1), interval);
                } else {
                    resolve(null);
                }
            };
            tick(retries);
        });
    }

    /**
     * 构建「米游社素材数字 id -> {type, item, tier}」映射。
     * - 条目带 ids 数组：tier = 命中 id 在数组中的下标（素材阶数 绿->蓝->紫->金）
     * - 条目带单个 id：tier = 0
     * - GI_SPECIAL 特例优先生效（与 seelieEx 一致）
     */
    function buildItemIdMap(items) {
        const map = {};
        for (const [key, info] of Object.entries(items || {})) {
            if (!info || typeof info.type !== 'string') continue;
            if (Array.isArray(info.ids)) {
                info.ids.forEach((id, tier) => { map[id] = {type: info.type, item: key, tier}; });
            } else if (info.id != null) {
                map[info.id] = {type: info.type, item: key, tier: 0};
            }
        }
        Object.assign(map, GI_SPECIAL);
        return map;
    }

    /** 构建「米游社角色/武器数字 id -> seelie key」反查表（过滤 id<=0 哨兵，旅行者变体即被跳过） */
    function buildIdToKeyMap(catalog) {
        const map = {};
        for (const [key, entry] of Object.entries(catalog || {})) {
            if (entry && typeof entry.id === 'number' && entry.id > 0) {
                map[entry.id] = key;
            }
        }
        return map;
    }

    // ====================================================================
    // 4. 通用请求与按钮状态
    // ====================================================================

    /** GM_xmlhttpRequest 的 Promise 封装：GET 并解析 JSON */
    function gmFetchJson(url) {
        return new Promise((resolve, reject) => {
            GM_xmlhttpRequest({
                method: "GET",
                url: url,
                headers: {"accept": "application/json"},
                responseType: "text",
                onload: function(response) {
                    if (response.status === 200) {
                        try {
                            resolve(JSON.parse(response.responseText));
                        } catch (e) {
                            reject(new Error('API返回数据不是有效的JSON格式'));
                        }
                    } else {
                        reject(new Error(`HTTP ${response.status}`));
                    }
                },
                onerror: function() {
                    reject(new Error('网络错误（检查 AyakaSync 服务是否启动）'));
                }
            });
        });
    }

    /**
     * 更新按钮状态和文本
     * @param {string} status - 'normal', 'loading', 'success', 'error'
     * @param {string} text - 按钮显示的文本
     */
    function updateButton(status, text) {
        const btn = document.getElementById(BUTTON_ID);
        if (!btn) return;

        btn.className = ''; // 清除所有状态类
        btn.textContent = text;

        if (status !== 'normal') {
            btn.classList.add(status);
        }
    }

    // ====================================================================
    // 5. 背包同步：/inventory/raw/{uid} -> 页面目录映射 -> inventory 键
    // ====================================================================

    /**
     * 原始背包数据 [{id, num, lack_num}] -> seelie inventory 数组。
     * value = num - lack_num（实际持有量），映射失败的 id 跳过并告警。
     */
    function convertRawInventory(rawList, idMap) {
        const inventory = [];
        for (const it of rawList) {
            const value = (it.num ?? 0) - (it.lack_num ?? 0);
            if (value <= 0) continue;
            const meta = idMap[it.id];
            if (!meta) {
                console.warn(`[Seelie Importer] 未匹配素材 id=${it.id}`);
                continue;
            }
            inventory.push({type: meta.type, item: meta.item, tier: meta.tier, value: value});
        }
        // 养成计算器不返回异梦溶媒的数量，固定其数值以便seelie规划使用（与 AyakaSync seelie 端点一致）
        inventory.push({type: "special", item: "dream_solvent", tier: 0, value: 999});
        return inventory;
    }

    async function syncInventoryForUID(uid, targetKeys, idMap) {
        if (!targetKeys || targetKeys.length === 0) return 'skipped';
        const rawList = await gmFetchJson(`${API_BASE_URL}/inventory/raw/${uid}`);
        if (!Array.isArray(rawList)) {
            throw new Error('背包数据不是数组');
        }
        const inventory = convertRawInventory(rawList, idMap);
        const text = JSON.stringify(inventory);
        targetKeys.forEach(key => localStorage.setItem(key, text));
        console.log(`[Seelie Importer] UID ${uid} 背包同步成功：${inventory.length} 条 -> ${targetKeys.join(', ')}`);
        return 'success';
    }

    // ====================================================================
    // 6. 角色/天赋同步：/characters/raw/{uid} -> 合并写入 `${account}-goals`
    // ====================================================================

    /**
     * 归一化角色条目，兼容两种格式：
     * - 米游社原始格式：level_current / promote_level / constellation_num / skill_list[{max_level, level_current}] / weapon
     * - AyakaSync 简化格式：level / talents.{normal|skill|burst}（对象或数字）/ weapon.level
     */
    function normalizeCharacter(c) {
        if (c.skill_list) {
            // max_level==10 的恰好 3 条为战斗天赋，接口顺序即 普攻 -> 战技 -> 爆发（seelieEx 过滤规则）
            const combat = (c.skill_list || []).filter(s => s.max_level === 10);
            const talents = {};
            combat.slice(0, TALENT_KEYS.length).forEach((s, i) => { talents[TALENT_KEYS[i]] = s.level_current; });
            return {
                id: c.id,
                name: c.name,
                level: c.level_current,
                promote: c.promote_level,
                cons: c.constellation_num,
                weapon: c.weapon ? {id: c.weapon.id, name: c.weapon.name, level: c.weapon.level_current} : null,
                talents: talents,
            };
        }
        const t = c.talents || {};
        const pick = (k) => {
            const v = t[k];
            if (v == null) return null;
            return typeof v === 'number' ? v : v.level_current;
        };
        return {
            id: c.id,
            name: c.name,
            level: c.level != null ? c.level : c.level_current,
            promote: c.promote_level,
            cons: c.constellation_num,
            weapon: c.weapon ? {
                id: c.weapon.id,
                name: c.weapon.name,
                level: c.weapon.level != null ? c.weapon.level : c.weapon.level_current,
            } : null,
            talents: {normal: pick('normal'), skill: pick('skill'), burst: pick('burst')},
        };
    }

    /** 由等级+突破档解析唯一档位（与 seelieEx genshin/seelie.ts resolveStatus 一致） */
    function resolveStatus(level, promote) {
        const closest = CHARACTER_STATUS_LIST.filter(s => s.level <= level).pop() || CHARACTER_STATUS_LIST[0];
        const candidates = CHARACTER_STATUS_LIST.filter(s => s.level === closest.level);
        const hit = typeof promote === 'number' ? candidates.find(s => s.asc === promote) : undefined;
        return {...(hit || candidates[0])};
    }

    /** 目标档位「只增不减」合并，并 snap 回合法档位（与 seelieEx addCharacterGoal 一致） */
    function mergeStatus(oldGoal, newStatus) {
        const level = Math.max(oldGoal.level, newStatus.level);
        const asc = Math.min(Math.max(oldGoal.asc, newStatus.asc), 6);
        const hit = CHARACTER_STATUS_LIST.find(s => s.level === level && s.asc === asc);
        return hit ? {...hit} : {...newStatus};
    }

    /**
     * 把角色数据合并进指定 seelie 账号的 goals（`${account}-goals`）。
     * 合并语义与 seelieEx genshin/seelie.ts 一致：
     * - 角色：current 取接口值；goal 只增不减；cons（命座）只增不减
     * - 天赋：current 取接口值；goal 只增不减（缺省按 1 处理）
     * - 武器：关联角色模式（按 character 去重）；current 取接口值（未突破档）；goal 只增不减
     * 旅行者（运行时目录 id=0 哨兵）无法反查 key，自动跳过。
     */
    function syncGoalsForAccount(accName, rawCharacters, runtime) {
        const goalsKey = `${accName}-goals`;
        let goals;
        try {
            goals = JSON.parse(localStorage.getItem(goalsKey) || "[]");
        } catch (e) {
            goals = [];
        }
        if (!Array.isArray(goals)) goals = [];

        const charMap = buildIdToKeyMap(runtime.characters);
        const weaponMap = buildIdToKeyMap(runtime.weapons);
        let nextId = goals.reduce((m, g) => Math.max(m, typeof g.id === 'number' ? g.id : 0), 0) + 1;

        let synced = 0, skipped = 0;
        for (const raw of rawCharacters) {
            const c = normalizeCharacter(raw);
            const charKey = charMap[c.id];
            if (!charKey || c.level == null) {
                skipped++;
                console.warn(`[Seelie Importer] 跳过无法映射的角色 id=${c.id} name=${c.name}`);
                continue;
            }
            synced++;

            // 角色目标
            const status = resolveStatus(c.level, c.promote);
            let g = goals.find(x => x.type === 'character' && x.character === charKey);
            if (!g) {
                g = {type: 'character', character: charKey, id: nextId++};
                goals.push(g);
            }
            g.current = status;
            g.goal = g.goal ? mergeStatus(g.goal, status) : {...status};
            if (c.cons != null || g.cons != null) {
                g.cons = Math.max(g.cons || 0, c.cons || 0); // 命座只增不减
            }

            // 天赋目标
            if (c.talents.normal != null) {
                let tg = goals.find(x => x.type === 'talent' && x.character === charKey);
                if (!tg) {
                    tg = {type: 'talent', character: charKey, c3: false, c5: false, id: nextId++};
                    goals.push(tg);
                }
                for (const k of TALENT_KEYS) {
                    const cur = c.talents[k] != null ? c.talents[k] : 1;
                    const old = tg[k] || {current: cur, goal: cur};
                    tg[k] = {current: cur, goal: Math.max(old.goal, cur)};
                }
            }

            // 武器目标（关联角色）
            if (c.weapon && c.weapon.id) {
                const wKey = weaponMap[c.weapon.id];
                if (wKey) {
                    const ws = resolveStatus(c.weapon.level);
                    let wg = goals.find(x => x.type === 'weapon' && x.character === charKey);
                    if (!wg) {
                        wg = {type: 'weapon', character: charKey, weapon: wKey, id: nextId++};
                        goals.push(wg);
                    }
                    wg.weapon = wKey;
                    wg.current = ws;
                    wg.goal = wg.goal ? mergeStatus(wg.goal, ws) : {...ws};
                } else {
                    console.warn(`[Seelie Importer] 未匹配武器 id=${c.weapon.id} name=${c.weapon.name}`);
                }
            }
        }

        localStorage.setItem(goalsKey, JSON.stringify(goals));
        return {synced, skipped, account: accName};
    }

    async function syncCharactersForUID(uid, accNames, runtime) {
        if (!accNames || accNames.length === 0) return 'skipped';
        let rawCharacters = await gmFetchJson(`${API_BASE_URL}/characters/raw/${uid}`);
        // 兼容米游示信封格式 {retcode, data:{list}} 与裸数组两种返回
        if (rawCharacters && !Array.isArray(rawCharacters) && rawCharacters.data && Array.isArray(rawCharacters.data.list)) {
            rawCharacters = rawCharacters.data.list;
        }
        if (!Array.isArray(rawCharacters)) {
            throw new Error('角色数据不是数组');
        }
        const results = accNames.map(acc => syncGoalsForAccount(acc, rawCharacters, runtime));
        const detail = results.map(r => `${r.account}:${r.synced}角色${r.skipped ? `(跳过${r.skipped})` : ''}`).join(', ');
        console.log(`[Seelie Importer] UID ${uid} 角色/天赋同步成功 -> ${detail}`);
        return 'success';
    }

    // ====================================================================
    // 7. 协调所有 UID 的同步，并更新按钮状态
    // ====================================================================

    async function startAllImports() {
        const allUids = Object.keys(UID_CONFIG);

        if (allUids.length === 0) {
            updateButton('error', '错误: UID配置为空');
            sessionStorage.setItem(SESSION_SYNC_KEY, 'true');
            setTimeout(() => updateButton('normal', '同步背包与角色天赋'), 3000);
            return;
        }

        // 页面运行时目录是映射的前提，等待其就绪
        const runtime = await waitForRuntimeData();
        if (!runtime) {
            updateButton('error', '错误: 无法读取seelie页面目录');
            console.error('[Seelie Importer] 无法读取 #app._vnode.component.data（seelie 页面结构可能已变化）');
            sessionStorage.setItem(SESSION_SYNC_KEY, 'true');
            setTimeout(() => updateButton('normal', '同步背包与角色天赋'), 3000);
            return;
        }
        const idMap = buildItemIdMap(runtime.items);

        updateButton('loading', `正在同步 ${allUids.length} 个账号...`);

        const tasks = allUids.map(async (uid) => {
            const parts = [];
            const accNames = UID_CONFIG[uid];
            // 账号名派生写入键：背包 -> `${账号名}-inventory`，角色/天赋 -> `${账号名}-goals`
            const invKeys = (accNames || []).map(acc => `${acc}-inventory`);
            const invPromise = syncInventoryForUID(uid, invKeys, idMap)
                .then(s => ({kind: 'inventory', status: s}))
                .catch(e => {
                    console.error(`[Seelie Importer] UID ${uid} 背包同步失败:`, e.message);
                    return {kind: 'inventory', status: 'failed', error: e.message};
                });
            const charPromise = syncCharactersForUID(uid, accNames, runtime)
                .then(s => ({kind: 'characters', status: s}))
                .catch(e => {
                    console.error(`[Seelie Importer] UID ${uid} 角色/天赋同步失败:`, e.message);
                    return {kind: 'characters', status: 'failed', error: e.message};
                });
            parts.push(await invPromise, await charPromise);
            return parts;
        });

        const settled = await Promise.allSettled(tasks);

        // 统计：每个 uid 的背包与角色两项任务
        const allParts = settled.flatMap(r => r.status === 'fulfilled' ? r.value : [{kind: 'unknown', status: 'failed'}]);
        const invResults = allParts.filter(p => p.kind === 'inventory' && p.status !== 'skipped');
        const charResults = allParts.filter(p => p.kind === 'characters' && p.status !== 'skipped');
        const okCount = allParts.filter(p => p.status === 'success').length;
        const failCount = allParts.filter(p => p.status === 'failed').length;
        const totalRelevant = invResults.length + charResults.length;

        let finalStatus = 'normal';
        let finalMessage = '同步背包与角色天赋';
        if (totalRelevant === 0) {
            finalMessage = '未配置同步目标';
        } else if (failCount === 0) {
            finalStatus = 'success';
            finalMessage = `全部同步成功 (物品${invResults.length}/角色${charResults.length})`;
        } else {
            finalStatus = 'error';
            finalMessage = `同步: ${okCount} 成功, ${failCount} 失败`;
        }

        let reloadHint = okCount > 0 ? ` (${RELOAD_DELAY_MS / 1000}秒后重载)` : " (不重载)";
        updateButton(finalStatus, finalMessage + reloadHint);

        // 设置会话标记，无论是否成功，确保不会自动重复同步
        sessionStorage.setItem(SESSION_SYNC_KEY, 'true');

        // 只在至少有一项同步成功时执行 reload（seelie 需要重载才能读入新写的 inventory/goals）
        if (okCount > 0) {
            setTimeout(() => {
                console.log('[Seelie Importer] 发现成功同步，正在重载页面...');
                window.location.reload();
            }, RELOAD_DELAY_MS);
        } else {
            setTimeout(() => updateButton('normal', '同步背包与角色天赋'), 3000);
        }
    }

    // ====================================================================
    // 8. 初始化和按钮创建
    // ====================================================================

    function createImporterButton() {
        const button = document.createElement('button');
        button.id = BUTTON_ID;
        button.textContent = `同步背包与角色天赋`;

        button.addEventListener('click', startAllImports);

        document.body.appendChild(button);

        // 自动同步逻辑：检查 sessionStorage 中是否有同步标记
        if (sessionStorage.getItem(SESSION_SYNC_KEY) !== 'true') {
            // 如果没有标记，执行自动同步。延迟 500ms 确保 DOM 稳定。
            console.log('[Seelie Importer] 检测到新会话，开始自动同步（背包 + 角色/天赋）...');
            updateButton('loading', '自动同步中...');
            setTimeout(startAllImports, 500);
        } else {
            console.log('[Seelie Importer] 本会话已同步，跳过自动同步。');
        }
    }

    // 在页面加载完成后创建按钮
    window.addEventListener('load', createImporterButton);

})();
