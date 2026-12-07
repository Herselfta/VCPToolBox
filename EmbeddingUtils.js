// EmbeddingUtils.js
const fs = require('fs').promises;
const path = require('path');
const { getTokenCount, encoding: sharedEncoding } = require("./TextChunker.js");
const encoding = sharedEncoding || require("@dqbd/tiktoken").get_encoding("cl100k_base");

// 配置
const { inputMaxTokens, batchTargetTokens } = require('./modules/embeddingTokenBudget');
const MAX_BATCH_ITEMS = parseInt(process.env.EMBEDDING_MAX_BATCH_ITEMS, 10) || 32; // Embedding 单批最大条数，可通过 env 控制
const DEFAULT_CONCURRENCY = Math.max(1, parseInt(process.env.TAG_VECTORIZE_CONCURRENCY, 10) || 1); // 🌟 默认并发降为 1，严格排队，避免瞬间冲垮服务商（10 RPM 现金账户）
const REQUEST_DELAY_MS = parseInt(process.env.EMBEDDING_REQUEST_DELAY_MS, 10) || 300; // 🌟 批次请求间防风暴延迟 (ms)
const MAX_RPS = Math.max(1, parseInt(process.env.EMBEDDING_MAX_RPS, 10) || 1); // 🌟 每秒最大请求数 (RPS) 限制，默认对齐服务商 10 RPM 的谨慎值
const EMBEDDING_MAX_RPM = Math.max(1, parseInt(process.env.EMBEDDING_MAX_RPM, 10) || 10); // 🌟 服务商全局 RPM 上限（现金账户，默认 10）
const MIN_REQUEST_INTERVAL_MS = Math.max(200, Math.round(60000 / EMBEDDING_MAX_RPM)); // 请求最小间隔，直接对齐服务商 RPM
const DEFAULT_INFLIGHT_TIMEOUT_MS = parseInt(process.env.EMBEDDING_INFLIGHT_TIMEOUT_MS, 10) || 30000;

// 🛡️ 全局速率控制与 429/403 熔断保护状态
let globalCooldownUntil = 0;
let lastRequestTimestamp = 0; // 上次真实发出请求的时刻，用于对齐 RPM 的最小间隔
const requestTimestamps = [];

let lastCooldownLogTime = 0;
let rateLimitQueue = Promise.resolve();

function _waitForRateLimit() {
    const turn = rateLimitQueue.then(_reserveRateLimitSlot);
    rateLimitQueue = turn.catch(() => {});
    return turn;
}

async function _reserveRateLimitSlot() {
    const now = Date.now();
    // 0. 对齐服务商 RPM 的最小请求间隔（每分钟最多 EMBEDDING_MAX_RPM 次）
    const elapsedSinceLast = now - lastRequestTimestamp;
    if (lastRequestTimestamp > 0 && elapsedSinceLast < MIN_REQUEST_INTERVAL_MS) {
        await new Promise(r => setTimeout(r, MIN_REQUEST_INTERVAL_MS - elapsedSinceLast));
    }
    const currentTime = Date.now();

    // 1. 检查全局 429/403 冷却
    if (currentTime < globalCooldownUntil) {
        const waitMs = globalCooldownUntil - currentTime;
        if (currentTime - lastCooldownLogTime > 5000) {
            lastCooldownLogTime = currentTime;
            console.warn(`[Embedding] 🛡️ 全局 429 速率保护生效中，挂起后续请求 ${(waitMs / 1000).toFixed(1)} 秒...`);
        }
        await new Promise(r => setTimeout(r, waitMs));
    }

    // 2. 滑动窗口 RPS 限制 (每秒不超过 MAX_RPS 次请求)
    while (true) {
        const t = Date.now();
        // 清理 1 秒前的记录
        while (requestTimestamps.length > 0 && requestTimestamps[0] <= t - 1000) {
            requestTimestamps.shift();
        }
        if (requestTimestamps.length < MAX_RPS) {
            requestTimestamps.push(t);
            lastRequestTimestamp = t;
            break;
        }
        // 达到 RPS 门限，平滑等待 100ms
        await new Promise(r => setTimeout(r, 100));
    }
}

function _triggerGlobalCooldown(durationMs = 15000) {
    const until = Date.now() + durationMs;
    if (until > globalCooldownUntil) {
        globalCooldownUntil = until;
        console.warn(`[Embedding] 🚨 收到 429/403 限流或拒绝响应！触发全局熔断保护 ${(durationMs / 1000).toFixed(1)} 秒，强行挂起后续所有并发批次。`);
    }
}

function _sleepAbortable(ms, signal, reasonMessage = 'Embedding wait aborted') {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            const abortErr = new Error(reasonMessage);
            abortErr.name = 'AbortError';
            reject(abortErr);
            return;
        }
        const onAbort = () => {
            clearTimeout(timer);
            const abortErr = new Error(reasonMessage);
            abortErr.name = 'AbortError';
            reject(abortErr);
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener?.('abort', onAbort);
            resolve();
        }, ms);
        if (signal) {
            signal.addEventListener('abort', onAbort, { once: true });
        }
    });
}

function _awaitWithCallerDetach(promise, signal, reasonMessage = 'Embedding caller detached on abort') {
    if (!signal) return promise;
    return new Promise((resolve, reject) => {
        if (signal.aborted) {
            promise.catch(() => {});
            const abortErr = new Error(reasonMessage);
            abortErr.name = 'AbortError';
            reject(abortErr);
            return;
        }
        const onAbort = () => {
            promise.catch(() => {});
            const abortErr = new Error(reasonMessage);
            abortErr.name = 'AbortError';
            reject(abortErr);
        };
        signal.addEventListener('abort', onAbort, { once: true });
        promise.then(
            val => {
                signal.removeEventListener('abort', onAbort);
                resolve(val);
            },
            err => {
                signal.removeEventListener('abort', onAbort);
                reject(err);
            }
        );
    });
}
const EMBEDDING_AUDIT_LOG_ENABLED = String(process.env.EMBEDDING_AUDIT_LOG_ENABLED || 'false').toLowerCase() === 'true';
const EMBEDDING_AUDIT_LOG_DIR = path.join(__dirname, 'DebugLog');
const EMBEDDING_AUDIT_LOG_FILE = path.join(EMBEDDING_AUDIT_LOG_DIR, 'embeddinglog');

/**
 * 将成功向量化的原文写入独立审计日志。
 * 日志写入失败不会影响正常的向量化流程，也不会进入服务器日志系统。
 */
async function _writeEmbeddingAuditLog(texts) {
    if (!EMBEDDING_AUDIT_LOG_ENABLED || !texts || texts.length === 0) return;

    const records = texts.map(content => JSON.stringify({
        timestamp: new Date().toISOString(),
        content
    })).join('\n') + '\n';

    try {
        await fs.mkdir(EMBEDDING_AUDIT_LOG_DIR, { recursive: true });
        await fs.appendFile(EMBEDDING_AUDIT_LOG_FILE, records, 'utf8');
    } catch (_) {
        // 开发审计日志不得影响向量服务，也不转发到服务器日志。
    }
}

function _splitModelList(value) {
    return String(value || '')
        .split(/[,，]/)
        .map(model => model.trim())
        .filter(Boolean);
}

function _getEmbeddingModelCandidates(config = {}) {
    const candidates = [];

    const addModel = (model) => {
        const normalized = String(model || '').trim();
        if (normalized && !candidates.includes(normalized)) {
            candidates.push(normalized);
        }
    };

    addModel(config.model || process.env.WhitelistEmbeddingModel);

    if (Array.isArray(config.modelBackups)) {
        config.modelBackups.forEach(addModel);
    } else if (config.modelBackups) {
        _splitModelList(config.modelBackups).forEach(addModel);
    }

    _splitModelList(process.env.EmbeddingModelBackups).forEach(addModel);

    for (let i = 1; i <= 9; i++) {
        addModel(process.env[`EmbeddingModelBackup${i}`]);
    }

    // 兼容用户误把多个备援写进单个变量的情况。
    _splitModelList(process.env.EmbeddingModelBackup).forEach(addModel);

    return candidates.length > 0 ? candidates : ['google/gemini-embedding-001'];
}

/**
 * 内部函数：发送单个批次
 */
async function _sendBatch(batchTexts, config = {}, batchNumber = 1) {
    const { default: fetch } = await import('node-fetch');
    const modelCandidates = _getEmbeddingModelCandidates(config);
    const upstream = require('./modules/trustRuntime').upstream();
    const rawApiUrl = config?.apiUrl || process.env.EMBEDDING_API_URL || upstream.apiUrl || '';
    const apiUrl = String(rawApiUrl).replace(/\/+$/, '');
    const apiKey = config?.apiKey || process.env.EMBEDDING_API_KEY || upstream.apiKey || '';
    const baseDelay = 1000;

    if (!apiUrl || !apiKey) {
        throw new Error(`Embedding API URL or API Key is unconfigured (apiUrl: "${apiUrl}")`);
    }

    // 🛡️ 记录候选模型链的最终失败原因；若全部候选均失败，在末尾抛出，避免静默返回 undefined
    let lastError = null;
    const throwIfEmbeddingAborted = () => {
        if (config?.signal?.aborted) {
            const abortErr = new Error('Embedding request aborted');
            abortErr.name = 'AbortError';
            throw abortErr;
        }
    };

    for (let attempt = 1; attempt <= modelCandidates.length; attempt++) {
        throwIfEmbeddingAborted();
        const model = modelCandidates[attempt - 1];
        let modelRetry = 0;
        const maxModelRetries = 2;

        while (modelRetry <= maxModelRetries) {
            try {
                // 🛡️ 每次网络请求前，强制通过全局速率窗口检查（控制 QPS/RPS 与 429 冷却）
                await _waitForRateLimit();
                throwIfEmbeddingAborted();

                const requestUrl = `${apiUrl}/v1/embeddings`;
                const requestBody = { model, input: batchTexts };

                // 默认发送配置维度；不支持 dimensions 参数的模型可通过环境变量关闭。
                const sendDimensions = String(process.env.EMBEDDING_SEND_DIMENSIONS || 'true').trim().toLowerCase() !== 'false';
                const dim = parseInt(process.env.VECTORDB_DIMENSION, 10);
                if (sendDimensions && !isNaN(dim)) {
                    requestBody.dimensions = dim;
                }

                const requestHeaders = { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` };
                const fetchImpl = typeof config?.fetchImpl === 'function' ? config.fetchImpl : fetch;
                const inflightTimeoutMs = Number.isFinite(config?.inflightTimeoutMs) && config.inflightTimeoutMs > 0
                    ? config.inflightTimeoutMs
                    : DEFAULT_INFLIGHT_TIMEOUT_MS;
                const inflightSignal = (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function')
                    ? AbortSignal.timeout(inflightTimeoutMs)
                    : undefined;

                // 已发上网卡的单批请求不绑调用方取消信号，允许后台自然收割结果写回缓存；仅由独立超时防止TCP死连接
                const response = await fetchImpl(requestUrl, {
                    method: 'POST',
                    headers: requestHeaders,
                    body: JSON.stringify(requestBody),
                    ...(inflightSignal ? { signal: inflightSignal } : {})
                });

                const responseBodyText = await response.text();

                if (!response.ok) {
                    if (response.status === 429 || response.status === 403) {
                        throwIfEmbeddingAborted();
                        modelRetry++;
                        const waitTime = Math.min(10000 * modelRetry, 30000);
                        console.warn(`[Embedding] Batch ${batchNumber} model "${model}" rate limited (${response.status}). 触发熔断保护，挂起 ${waitTime / 1000}s 并重试 (${modelRetry}/${maxModelRetries})...`);
                        _triggerGlobalCooldown(waitTime);
                        await _sleepAbortable(waitTime, config?.signal, 'Embedding 429 backoff aborted');
                        if (modelRetry <= maxModelRetries) {
                            continue; // 重试同一个模型（下一次 continue 前会经过 _waitForRateLimit，遵守 RPM）
                        }
                        // 重试耗尽：记录后 break while，切到下一个候选模型（外层 for）
                        lastError = new Error(`API Error ${response.status}: ${responseBodyText.substring(0, 500)}`);
                        if (response.status === 429) {
                            lastError.status = 429;
                            lastError.code = 'EMBEDDING_RATE_LIMITED';
                        }
                        break;
                    }
                    throw new Error(`API Error ${response.status}: ${responseBodyText.substring(0, 500)}`);
                }

                let data;
                try {
                    data = JSON.parse(responseBodyText);
                } catch (parseError) {
                    console.error(`[Embedding] JSON Parse Error for Batch ${batchNumber}:`);
                    console.error(`Response (first 500 chars): ${responseBodyText.substring(0, 500)}`);
                    throw new Error(`Failed to parse API response as JSON: ${parseError.message}`);
                }

                // 增强的响应结构验证和详细错误信息
                if (!data) {
                    throw new Error(`API returned empty/null response`);
                }

                // 检查是否是错误响应
                if (data.error) {
                    const errorMsg = data.error.message || JSON.stringify(data.error);
                    const errorCode = data.error.code || response.status;
                    if (errorCode === 429 || errorCode === 403 || String(errorMsg).includes('rate limit') || String(errorMsg).includes('quota')) {
                        _triggerGlobalCooldown(15000);
                    }
                    console.error(`[Embedding] API Error for Batch ${batchNumber}:`);
                    console.error(`  Error Code: ${errorCode}`);
                    console.error(`  Error Message: ${errorMsg}`);
                    console.error(`  Hint: Check if embedding model "${model}" is available on your API server`);
                    throw new Error(`API Error ${errorCode}: ${errorMsg}`);
                }

                if (!data.data) {
                    console.error(`[Embedding] Missing 'data' field in response for Batch ${batchNumber}`);
                    console.error(`Response keys: ${Object.keys(data).join(', ')}`);
                    console.error(`Response preview: ${JSON.stringify(data).substring(0, 500)}`);
                    throw new Error(`Invalid API response structure: missing 'data' field`);
                }

                if (!Array.isArray(data.data)) {
                    console.error(`[Embedding] 'data' field is not an array for Batch ${batchNumber}`);
                    console.error(`data type: ${typeof data.data}`);
                    console.error(`data value: ${JSON.stringify(data.data).substring(0, 200)}`);
                    throw new Error(`Invalid API response structure: 'data' is not an array`);
                }

                if (data.data.length === 0) {
                    console.warn(`[Embedding] Warning: Batch ${batchNumber} returned empty embeddings array`);
                }

                const sortedData = data.data.sort((a, b) => a.index - b.index);
                const successfullyVectorizedTexts = sortedData
                    .filter(item => item && item.embedding && Number.isInteger(item.index) && item.index >= 0 && item.index < batchTexts.length)
                    .map(item => batchTexts[item.index]);

                await _writeEmbeddingAuditLog(successfullyVectorizedTexts);

                return sortedData.map(item => item.embedding);

            } catch (e) {
                if (config?.signal?.aborted) {
                    throwIfEmbeddingAborted();
                }
                if (e?.name === 'AbortError' && config?.signal) {
                    throw e;
                }
                console.warn(`[Embedding] Batch ${batchNumber}, Model "${model}" failed (attempt ${attempt}/${modelCandidates.length}, retry ${modelRetry}/${maxModelRetries}): ${e.message}`);
                if (modelRetry < maxModelRetries && /429|403|fetch failed|timeout|socket/i.test(e.message)) {
                    modelRetry++;
                    await _sleepAbortable(baseDelay * modelRetry, config?.signal, 'Embedding retry wait aborted');
                    continue;
                }
                lastError = e;
                if (attempt === modelCandidates.length) break; // 所有候选均失败
                await _sleepAbortable(baseDelay * attempt, config?.signal, 'Embedding retry wait aborted');
                break; // 尝试下一个候选模型
            }
        }
    }
    if (lastError) throw lastError;
}

/**
 * 🚀 终极版：并发批量获取 Embeddings
 * 🛡️ 核心保证：返回数组长度 === 输入 texts 长度，跳过/失败的位置填 null
 */
async function getEmbeddingsBatch(texts, config) {
    if (!texts || texts.length === 0) return [];

    // 1. ⚡️ 第一步：纯 CPU 操作，先把所有文本切分成 Batches
    //    同时记录每个文本在原始数组中的索引，以便后续对齐
    const batches = [];         // 每个元素: { texts: string[], originalIndices: number[] }
    let currentBatchTexts = [];
    let currentBatchIndices = [];
    let currentBatchTokens = 0;
    const oversizeIndices = new Set(); // 记录被跳过的超长文本位置

    for (let i = 0; i < texts.length; i++) {
        const text = texts[i];
        if (!text || typeof text !== 'string' || !text.trim()) {
            console.warn(`[Embedding] ⚠️ Text at index ${i} is empty/whitespace, skipping.`);
            oversizeIndices.add(i);
            continue; // Skip empty/invalid text，位置记为 oversize/null
        }

        const textTokens = typeof getTokenCount === 'function'
            ? getTokenCount(text)
            : encoding.encode(text).length;
        if (textTokens > inputMaxTokens) {
            console.warn(`[Embedding] ⚠️ Text at index ${i} exceeds token limit (${textTokens} > ${inputMaxTokens}), skipping.`);
            oversizeIndices.add(i);
            continue; // Skip oversize，但记录位置
        }

        const isTokenFull = currentBatchTexts.length > 0 && (currentBatchTokens + textTokens > batchTargetTokens);
        const isItemFull = currentBatchTexts.length >= MAX_BATCH_ITEMS;

        if (isTokenFull || isItemFull) {
            batches.push({ texts: currentBatchTexts, originalIndices: currentBatchIndices });
            currentBatchTexts = [text];
            currentBatchIndices = [i];
            currentBatchTokens = textTokens;
        } else {
            currentBatchTexts.push(text);
            currentBatchIndices.push(i);
            currentBatchTokens += textTokens;
        }
    }
    if (currentBatchTexts.length > 0) {
        batches.push({ texts: currentBatchTexts, originalIndices: currentBatchIndices });
    }

    if (oversizeIndices.size > 0) {
        console.warn(`[Embedding] ⚠️ ${oversizeIndices.size} texts skipped due to token limit.`);
    }
    console.log(`[Embedding] Prepared ${batches.length} batches from ${texts.length} texts. Executing with concurrency: ${DEFAULT_CONCURRENCY}...`);

    // 2. 🌊 第二步：并发执行器
    const batchResults = new Array(batches.length); // 预分配结果数组，保证顺序
    let cursor = 0; // 当前处理到的批次索引
    let rateLimited = false; // 任一批在耗尽备援后仍遇 429 时，停止继续派发未启动批次

    // 定义 Worker：只要队列里还有任务，就不断抢任务做
    const worker = async (workerId) => {
        while (true) {
            if (config?.signal?.aborted) {
                const abortErr = new Error('Embedding batch worker aborted');
                abortErr.name = 'AbortError';
                throw abortErr;
            }
            if (rateLimited) break;
            // 🔒 获取任务索引 (原子操作模拟)
            const batchIndex = cursor++;
            if (batchIndex >= batches.length) break; // 没任务了，下班

            const batch = batches[batchIndex];
            try {
                // 在途批次静默收割并即时回调增量写库，调用侧若已中止则0ms先行脱钩
                const sendPromise = _sendBatch(batch.texts, config, batchIndex + 1).then(vectors => {
                    if (Array.isArray(vectors) && typeof config?.onBatchComplete === 'function') {
                        try {
                            config.onBatchComplete({
                                texts: batch.texts,
                                vectors,
                                originalIndices: batch.originalIndices,
                                batchIndex
                            });
                        } catch (hookErr) {
                            console.warn(`[Embedding] onBatchComplete hook error: ${hookErr.message}`);
                        }
                    }
                    return vectors;
                });
                const vectors = await _awaitWithCallerDetach(
                    sendPromise,
                    config?.signal,
                    'Embedding batch caller detached on abort'
                );
                batchResults[batchIndex] = {
                    vectors,
                    originalIndices: batch.originalIndices
                };
            } catch (e) {
                if (config?.signal?.aborted || (e?.name === 'AbortError' && config?.signal)) {
                    const abortErr = new Error('Embedding batch aborted');
                    abortErr.name = 'AbortError';
                    throw abortErr;
                }
                if (e?.status === 429 || e?.code === 'EMBEDDING_RATE_LIMITED') {
                    rateLimited = true;
                }
                // 🛡️ 不再让单个 batch 失败导致整个 Promise.all 崩溃
                // 而是记录失败，对应位置将填 null
                console.error(`[Embedding] ❌ Batch ${batchIndex + 1} failed permanently: ${e.message}`);
                batchResults[batchIndex] = {
                    vectors: null, // 标记为失败
                    originalIndices: batch.originalIndices,
                    error: e.message
                };
            }

            // 🌟 批次间平滑延时，防止防风暴瞬间喷发
            if (REQUEST_DELAY_MS > 0) {
                await new Promise(r => setTimeout(r, REQUEST_DELAY_MS));
            }
        }
    };

    // 启动 N 个 Worker（按批次总数与可配并发度收敛）
    const concurrency = Number.isInteger(config?.concurrency) && config.concurrency > 0
        ? Math.min(config.concurrency, batches.length)
        : Math.min(DEFAULT_CONCURRENCY, batches.length);
    const workers = [];
    for (let i = 0; i < concurrency; i++) {
        workers.push(worker(i));
    }

    // 等待所有 Worker 下班
    await Promise.all(workers);

    // 3. 📦 第三步：按原始索引回填结果，保证 output.length === input.length
    const finalResults = new Array(texts.length).fill(null); // 默认全部为 null
    let successCount = 0;
    let failCount = 0;

    for (let i = 0; i < batchResults.length; i++) {
        const result = batchResults[i];
        if (!result || !result.vectors) {
            // 整个 batch 失败或因 429 熔断跳过，对应位置保持 null
            failCount += result ? result.originalIndices.length : batches[i].originalIndices.length;
            continue;
        }
        result.originalIndices.forEach((origIdx, vecIdx) => {
            finalResults[origIdx] = result.vectors[vecIdx] || null;
            if (result.vectors[vecIdx]) successCount++;
            else failCount++;
        });
    }

    failCount += oversizeIndices.size; // 超长文本也算失败

    if (failCount > 0) {
        console.warn(`[Embedding] ⚠️ Results: ${successCount} succeeded, ${failCount} failed/skipped out of ${texts.length} total.`);
    }

    return finalResults; // 🛡️ 长度严格等于 texts.length，失败位置为 null
}

/**
 * 余弦相似度计算（公共版本）
 * 供 toolExecutor / messageProcessor / 其他模块复用
 */
function cosineSimilarity(a, b) {
    if (!a || !b || a.length !== b.length) return 0;
    let dot = 0, normA = 0, normB = 0;
    for (let i = 0; i < a.length; i++) {
        dot += a[i] * b[i];
        normA += a[i] * a[i];
        normB += b[i] * b[i];
    }
    return dot / (Math.sqrt(normA) * Math.sqrt(normB) + 1e-8);
}

module.exports = {
    getEmbeddingsBatch,
    cosineSimilarity,
    waitForRateLimit: _waitForRateLimit,
    triggerGlobalCooldown: _triggerGlobalCooldown,
};
