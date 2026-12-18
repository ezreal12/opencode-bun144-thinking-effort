// Every export in this file must be a plugin function — `getLegacyPlugins`
// (src/plugin/index.ts) throws on anything else.
// Mirrors oh-my-openagent: a plugin registers a primary agent through the config
// hook and the user's config names that agent as default_agent.
export default async () => ({
  config: async (cfg: { agent?: Record<string, unknown> }) => {
    cfg.agent = cfg.agent ?? {}
    cfg.agent["plugin_primary"] = {
      description: "Primary agent added by a plugin via the config hook",
      mode: "primary",
    }
  },
})
