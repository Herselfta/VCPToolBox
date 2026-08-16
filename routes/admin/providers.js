const express = require('express');
const providerRegistry = require('../../modules/providerRegistry.js');

module.exports = function(options) {
    const router = express.Router();

    // 读取全部 provider（key 明文返回，与管理面板既有 config.env 明文策略一致）
    router.get('/providers', async (req, res) => {
        try {
            res.json({ providers: providerRegistry.list() });
        } catch (error) {
            console.error('[AdminPanelRoutes API] Error listing providers:', error);
            res.status(500).json({ error: 'Failed to list providers', details: error.message });
        }
    });

    // 全量保存 provider（增/改/删统一走全量覆盖，落盘 providers.json 后靠 fs.watch 热生效）
    router.post('/providers', async (req, res) => {
        try {
            const body = req.body;
            const providers =
                body && typeof body.providers === 'object' && !Array.isArray(body.providers) && body.providers !== null
                    ? body.providers
                    : body && typeof body === 'object' && !Array.isArray(body)
                        ? body
                        : null;

            if (!providers) {
                return res.status(400).json({ error: 'Invalid providers data. Object with "providers" field expected.' });
            }

            const result = await providerRegistry.replaceAll(providers);
            res.json({ success: true, count: result.count, names: result.names, message: `已保存 ${result.count} 个 provider。` });
        } catch (error) {
            console.error('[AdminPanelRoutes API] Error saving providers:', error);
            res.status(500).json({ error: 'Failed to save providers', details: error.message });
        }
    });

    return router;
};
