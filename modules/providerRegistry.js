// modules/providerRegistry.js
// 后端多服务商注册表单例。
// 启动读根目录 providers.json（不存在则空表），fs.watch 热监听重读。
// 未知 provider 名字由调用方决定 400（resolve 返回 null），不静默回退。
// 风格对齐 modules/agentManager.js：显式缓存 + try/catch + [Tag] 日志。

const fs = require('fs').promises;
const fsSync = require('fs');
const path = require('path');

const PROVIDERS_FILE = path.join(__dirname, '..', 'providers.json');

class ProviderRegistry {
    constructor() {
        // providers: Map<name, { url, key }>；空 url/key 视为回退 config.env 的标记位
        this.providers = new Map();
        this._watcher = null;
    }

    /**
     * 启动时加载 providers.json 并启动热监听。
     * 文件不存在视为空表（不报错），仅打日志；调用方未配 provider 时全部回退 env。
     */
    async initialize() {
        console.log('[ProviderRegistry] Initializing...');
        await this.loadProviders();
        this.watchFile();
    }

    /**
     * 加载/重读 providers.json。
     * 解析失败时保留旧表（不 clear），避免热监听期间一次坏写导致全量 provider 失效。
     */
    async loadProviders() {
        let raw;
        try {
            raw = await fs.readFile(PROVIDERS_FILE, 'utf8');
        } catch (error) {
            if (error.code === 'ENOENT') {
                // 文件不存在：保留现有表（可能为空），不静默清空已有配置
                console.warn('[ProviderRegistry] providers.json not found. Provider resolution will fall back to env for all names.');
                return;
            }
            console.error('[ProviderRegistry] Error reading providers.json:', error.message);
            return;
        }

        let parsed;
        try {
            parsed = JSON.parse(raw);
        } catch (error) {
            // 解析失败：保留旧表，不 clear，避免热监听期间一次坏写清空全量配置
            console.error('[ProviderRegistry] Error parsing providers.json (keeping previous table):', error.message);
            return;
        }

        const next = new Map();
        const providersObj = parsed && typeof parsed === 'object' ? parsed.providers : null;
        if (providersObj && typeof providersObj === 'object') {
            for (const name of Object.keys(providersObj)) {
                const entry = providersObj[name];
                if (!entry || typeof entry !== 'object') continue;
                // url/key 允许留空（default 占位 = 回退 env）；类型强制 string
                const url = typeof entry.url === 'string' ? entry.url : '';
                const key = typeof entry.key === 'string' ? entry.key : '';
                const displayName = typeof entry.displayName === 'string' ? entry.displayName : '';
                next.set(name, { url, key, displayName });
            }
        }

        this.providers = next;
        console.log(`[ProviderRegistry] Loaded ${this.providers.size} provider(s): [${this.listNames().join(', ')}].`);
    }

    /**
     * 热监听 providers.json，变更后重读。文件被删时不清空（loadProviders ENOENT 分支已处理）。
     * 风格对齐 agentManager：fsSync.watch + eventType 过滤 + 错误兜底。
     */
    watchFile() {
        try {
            if (!fsSync.existsSync(PROVIDERS_FILE)) {
                console.log('[ProviderRegistry] providers.json not found, not watching for changes.');
                return;
            }
            this._watcher = fsSync.watch(PROVIDERS_FILE, (eventType, filename) => {
                if (eventType === 'change' || eventType === 'rename') {
                    console.log(`[ProviderRegistry] Detected change in ${filename}. Reloading providers...`);
                    this.loadProviders();
                }
            });
        } catch (error) {
            console.error('[ProviderRegistry] Failed to set up file watcher:', error.message);
        }
    }

    /**
     * 解析 provider 名字。
     * @param {string} name - provider 名（如 'gg'、'default'）
     * @returns {{url:string, key:string}|null} url/key 可能为空串（= 回退 env），未知名返回 null
     */
    resolve(name) {
        if (!name || typeof name !== 'string') return null;
        const entry = this.providers.get(name);
        if (!entry) return null;
        return { url: entry.url, key: entry.key };
    }

    /**
     * @param {string} name
     * @returns {boolean}
     */
    exists(name) {
        return typeof name === 'string' && this.providers.has(name);
    }

    /**
     * 针对请求解析最终上游 url/key，封装完整优先级链（解析逻辑单点收敛，三处覆盖点共用）：
     *   X-VCP-Provider（按名，未知名 → 400）> X-VCP-API-URL/KEY（裸头，向后兼容）> env 回退。
     * provider 命中时：其非空 url/key 覆盖后续链路；留空字段继续回退（default 占位即靠此回退 env）。
     * @param {object} headers - Express 请求头（小写键）
     * @param {{url:string, key:string}} envFallback - config.env 默认值（调用方读 process.env.API_URL/API_Key）
     * @returns {{ok:true, url:string, key:string} | {ok:false, status:400, error:string}}
     */
    resolveForRequest(headers, envFallback) {
        const customApiUrl = headers['x-vcp-api-url'] || headers['x-upstream-api-url'];
        const customApiKey = headers['x-vcp-api-key'] || headers['x-upstream-api-key'];
        const providerName = headers['x-vcp-provider'];

        // 保留名 'default'：显式走 env 回退（与 providers.json 的 default 占位语义一致），不当作未注册名报错
        if (providerName && providerName !== 'default') {
            const resolved = this.resolve(providerName);
            if (!resolved) {
                return {
                    ok: false,
                    status: 400,
                    error: `Unknown provider '${providerName}'. Available providers: [${this.listNames().join(', ')}]`,
                };
            }
            // provider 命中：非空字段优先，留空字段回退裸头 → env
            return {
                ok: true,
                url: resolved.url || customApiUrl || envFallback.url,
                key: resolved.key || customApiKey || envFallback.key,
            };
        }

        // 无 provider 头：裸头链路，向后兼容（VCPChat 现有机制零感知）
        return {
            ok: true,
            url: customApiUrl || envFallback.url,
            key: customApiKey || envFallback.key,
        };
    }

    /**
     * 已注册 provider 名字列表，用于 400 错误消息。
     * @returns {string[]}
     */
    listNames() {
        return Array.from(this.providers.keys());
    }

    /**
     * 返回当前注册表纯对象快照 { name: { url, key } }，供管理 API 读取。
     * @returns {Object<string, {url:string, key:string}>}
     */
    list() {
        const out = {};
        for (const [name, entry] of this.providers.entries()) {
            out[name] = { url: entry.url, key: entry.key, displayName: entry.displayName };
        }
        return out;
    }

    /**
     * 非敏感列表：仅 name + displayName，不含 url/key。供前端选择服务商使用。
     * @returns {{name:string, displayName:string}[]}
     */
    listPublic() {
        const out = [];
        for (const [name, entry] of this.providers.entries()) {
            out.push({ name, displayName: entry.displayName || name });
        }
        return out;
    }

    /**
     * 全量替换注册表并落盘 providers.json（管理 API 增删改统一入口）。
     * 先规范化入参（非对象/非法条目跳过），写盘成功后再更新内存表，避免写失败时内存与磁盘不一致。
     * 保留原文件 providers 之外的说明字段（_comment/_usage 等）。
     * @param {Object<string, {url:string, key:string}>} providersObj
     * @returns {Promise<{count:number, names:string[]}>}
     */
    async replaceAll(providersObj) {
        const next = new Map();
        if (providersObj && typeof providersObj === 'object') {
            for (const name of Object.keys(providersObj)) {
                const entry = providersObj[name];
                if (!entry || typeof entry !== 'object') continue;
                const url = typeof entry.url === 'string' ? entry.url.trim() : '';
                const key = typeof entry.key === 'string' ? entry.key.trim() : '';
                const displayName = typeof entry.displayName === 'string' ? entry.displayName.trim() : '';
                next.set(name, { url, key, displayName });
            }
        }
        await this._persistToFile(next);
        this.providers = next;
        console.log(`[ProviderRegistry] Saved ${this.providers.size} provider(s): [${this.listNames().join(', ')}].`);
        return { count: next.size, names: Array.from(next.keys()) };
    }

    /**
     * 写盘：保留原文件非 providers 字段，仅替换 providers。直接 writeFile 对齐 routes/admin/config.js 风格；
     * 一次坏写由 loadProviders 的 try/catch + 保留旧表兜底，不会清空已加载配置。
     */
    async _persistToFile(nextMap) {
        let doc = {};
        try {
            const raw = await fs.readFile(PROVIDERS_FILE, 'utf8');
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === 'object') {
                doc = parsed;
            }
        } catch (error) {
            // 文件不存在或解析失败：从空文档开始
        }

        const providersObj = {};
        for (const [name, entry] of nextMap.entries()) {
            providersObj[name] = { url: entry.url, key: entry.key };
            if (entry.displayName) providersObj[name].displayName = entry.displayName;
        }
        doc.providers = providersObj;

        await fs.writeFile(PROVIDERS_FILE, JSON.stringify(doc, null, 2) + '\n', 'utf-8');
    }
}

const providerRegistry = new ProviderRegistry();
module.exports = providerRegistry;
