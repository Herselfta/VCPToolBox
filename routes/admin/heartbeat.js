const express = require('express');

module.exports = function ({ pluginManager }) {
  const router = express.Router();
  const service = () => pluginManager?.getServiceModule('AgentHeartbeat');
  const fail = (res, e) => res.status(e.status || 500).json({ error: e.message || String(e) });
  const isValidName = name => service()?.isValidAgentName?.(name)
    || (typeof name === 'string' && name.length >= 1 && name.length <= 100 && !/[\\/\0\n\r\t]/.test(name) && name !== '.' && name !== '..');
  const requireService = res => {
    const svc = service();
    if (!svc) { res.status(503).json({ error: 'AgentHeartbeat unavailable' }); return null; }
    return svc;
  };
  const named = (req, res, { requireConfigured = true } = {}) => {
    const name = req.params.agent;
    if (!isValidName(name)) { res.status(400).json({ error: 'Invalid agent name' }); return null; }
    const svc = requireService(res);
    if (!svc) return null;
    if (requireConfigured && !svc.getAgentStatus(name)) { res.status(404).json({ error: 'Agent not configured' }); return null; }
    return { name, svc };
  };

  router.get('/heartbeat/status', (req, res) => {
    const svc = requireService(res);
    if (svc) res.json(svc.getStatus());
  });
  router.get('/heartbeat/agents', (req, res) => {
    const svc = requireService(res);
    if (svc) res.json({ agents: svc.getStatus().agents });
  });
  // 从 AgentAssistant.listAgents() 发现可配置心跳的 Agent（含已配置）
  router.get('/heartbeat/available', (req, res) => {
    const svc = requireService(res);
    if (svc) res.json(svc.listAvailableAgents());
  });
  // 一键为 AgentAssistant 中已存在的 Agent 生成心跳配置 + 空清单
  router.post('/heartbeat/agents/:agent/ensure', async (req, res) => {
    const x = named(req, res, { requireConfigured: false });
    if (!x) return;
    try { res.json(await x.svc.ensureAgent(x.name, req.body || {})); }
    catch (e) { fail(res, e); }
  });
  router.get('/heartbeat/agents/:agent/runs', (req, res) => {
    const x = named(req, res);
    if (x) res.json({ runs: x.svc.listRuns(x.name, Math.min(500, Number(req.query.limit) || 100)) });
  });
  router.post('/heartbeat/agents/:agent/trigger', (req, res) => {
    const x = named(req, res);
    if (!x) return;
    if (x.svc.isRunning(x.name)) return res.status(409).json({ error: 'busy' });
    const runId = x.svc.triggerAsync(x.name, String(req.body?.reason || 'manual').slice(0, 100), req.body?.force !== false);
    res.status(202).json({ runId });
  });
  for (const command of ['enable', 'disable']) {
    router.post(`/heartbeat/agents/:agent/${command}`, async (req, res) => {
      const x = named(req, res);
      if (!x) return;
      try { res.json(await x.svc.processToolCall({ command, agentName: x.name })); }
      catch (e) { fail(res, e); }
    });
  }
  router.put('/heartbeat/agents/:agent/config', async (req, res) => {
    const x = named(req, res);
    if (!x) return;
    try {
      const config = x.svc.getConfig();
      config.agents[x.name] = { ...config.agents[x.name], ...(req.body || {}) };
      res.json(await x.svc.writeConfig(config));
    } catch (e) { e.status = 400; fail(res, e); }
  });
  router.post('/heartbeat/reload', async (req, res) => {
    const svc = requireService(res);
    if (!svc) return;
    try { res.json(await svc.reloadConfig()); }
    catch (e) { fail(res, e); }
  });
  // 事件驱动场景配置（读/写插件级 config.env 的 HEARTBEAT_* 段）
  router.get('/heartbeat/scenario-config', (req, res) => {
    const svc = requireService(res);
    if (!svc) return;
    try { res.json(svc.getScenarioConfig()); }
    catch (e) { fail(res, e); }
  });
  router.put('/heartbeat/scenario-config', async (req, res) => {
    const svc = requireService(res);
    if (!svc) return;
    try { res.json(await svc.setScenarioConfig(req.body || {})); }
    catch (e) { fail(res, e); }
  });
  return router;
};
