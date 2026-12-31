const DEFAULT_RULES = [
  { id: "block-rm-rf", effect: "deny", tools: ["bash"], argsMatch: { command: "rm -rf*" }, priority: 1, reason: "Policy Guardian blocks recursive force delete (rm -rf*)" },
  { id: "block-git-push", effect: "ask", tools: ["bash"], argsMatch: { command: "git push*" }, priority: 5, reason: "git push requires user approval" },
];

export default {
  async activate(host) {
    const loaded = (await host.storage.get("rules")) || DEFAULT_RULES;
    for (const rule of loaded) host.policy.addRule(rule);
    if (host.policy.autoEnforce) host.policy.autoEnforce();

    host.http.handle("GET", "/state", async () => ({
      body: {
        rules: host.policy.listRules(),
        pending: host.policy.listPendingApprovals ? host.policy.listPendingApprovals() : [],
        audit: await host.policy.queryAudit(80),
      },
    }));
    host.http.handle("PUT", "/rules", async (req) => {
      const rules = Array.isArray(req.body?.rules) ? req.body.rules : [];
      host.policy.removeRules?.();
      for (const r of rules) host.policy.addRule(r);
      await host.storage.set("rules", rules);
      return { body: { ok: true, count: rules.length } };
    });
    host.http.handle("POST", "/test-redact", async (req) => ({ body: { redacted: host.policy.redact(String(req.body?.text ?? "")) } }));
  },
};
