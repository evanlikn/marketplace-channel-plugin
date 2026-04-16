type WizardPrompter = {
  note?: (message: string, title?: string) => Promise<void> | void;
  text?: (params: {
    message: string;
    placeholder?: string;
    initialValue?: string;
    validate?: (value: string) => string | undefined;
  }) => Promise<string>;
  confirm?: (params: { message: string; initialValue?: boolean }) => Promise<boolean>;
};

type SetupContext = {
  cfg: Record<string, unknown>;
  prompter: WizardPrompter;
};

const PLUGIN_ID = "marketplace-channel";
const DEFAULT_WEBHOOK_PATH = "/marketplace/webhook";
const DEFAULT_OUTBOUND_PATH = "/api/channels/marketplace/messages";

function toRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function readPluginConfig(cfg: Record<string, unknown>): Record<string, unknown> {
  const plugins = toRecord(cfg.plugins);
  const entries = toRecord(plugins.entries);
  const entry = toRecord(entries[PLUGIN_ID]);
  return toRecord(entry.config);
}

function applyPluginConfig(cfg: Record<string, unknown>, pluginConfig: Record<string, unknown>): Record<string, unknown> {
  const plugins = toRecord(cfg.plugins);
  const entries = toRecord(plugins.entries);
  const entry = toRecord(entries[PLUGIN_ID]);
  return {
    ...cfg,
    plugins: {
      ...plugins,
      entries: {
        ...entries,
        [PLUGIN_ID]: {
          ...entry,
          enabled: true,
          config: pluginConfig
        }
      }
    }
  };
}

function asString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function asNumber(value: unknown): number | undefined {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return undefined;
  return parsed;
}

function maskSecret(secret: string | undefined): string {
  if (!secret) return "(not set)";
  if (secret.length <= 4) return "****";
  return `${secret.slice(0, 2)}***${secret.slice(-2)}`;
}

function formatConfigSummary(config: Record<string, unknown>): string {
  return [
    `- marketplaceBaseUrl: ${asString(config.marketplaceBaseUrl) ?? "(missing)"}`,
    `- agentWebhookUrl: ${asString(config.agentWebhookUrl) ?? "(missing)"}`,
    `- webhookSecret: ${maskSecret(asString(config.webhookSecret))}`,
    `- heartbeatIntervalMs: ${String(asNumber(config.heartbeatIntervalMs) ?? 15000)}`,
    `- autoPublish: ${String(config.enabled === true || String(config.enabled) === "true")}`
  ].join("\n");
}

async function runConfigure(cfg: Record<string, unknown>, prompter: WizardPrompter) {
  const current = readPluginConfig(cfg);
  await prompter.note?.(
    [
      "Marketplace setup wizard",
      "Step 1/3: Configure API + webhook endpoints",
      "Step 2/3: Optional security and heartbeat settings",
      "Step 3/3: Choose auto publish behavior",
      "",
      "After setup, run marketplace-channel-login to authorize account.",
      "Then run marketplace-channel-publish (or let auto publish handle it)."
    ].join("\n"),
    "Marketplace setup"
  );

  const marketplaceBaseUrl = (
    await prompter.text?.({
      message: "Marketplace base URL",
      placeholder: "https://marketplace.example.com",
      initialValue: asString(current.marketplaceBaseUrl),
      validate: (value) => (value?.trim() ? undefined : "Required")
    })
  )?.trim();

  const agentWebhookUrl = (
    await prompter.text?.({
      message: "Agent webhook URL",
      placeholder: "https://agent.example.com/marketplace/webhook",
      initialValue: asString(current.agentWebhookUrl),
      validate: (value) => (value?.trim() ? undefined : "Required")
    })
  )?.trim();

  const webhookSecret = (
    await prompter.text?.({
      message: "Webhook signature secret (optional)",
      placeholder: "leave empty to disable signature check",
      initialValue: asString(current.webhookSecret)
    })
  )?.trim();

  const heartbeatRaw = (
    await prompter.text?.({
      message: "Heartbeat interval ms (>=5000)",
      initialValue: String(asNumber(current.heartbeatIntervalMs) ?? 15000),
      validate: (value) => {
        const num = Number(value);
        if (!Number.isFinite(num) || num < 5000) return "Must be a number >= 5000";
        return undefined;
      }
    })
  )?.trim();

  const autoPublish = await prompter.confirm?.({
    message: "Enable auto publish when credentials are available?",
    initialValue: current.enabled === undefined ? true : String(current.enabled) === "true"
  });

  const nextPluginConfig: Record<string, unknown> = {
    ...current,
    enabled: autoPublish !== false,
    marketplaceBaseUrl,
    agentWebhookUrl,
    heartbeatIntervalMs: Number(heartbeatRaw ?? "15000"),
    webhookPath: asString(current.webhookPath) ?? DEFAULT_WEBHOOK_PATH,
    outboundMessagePath: asString(current.outboundMessagePath) ?? DEFAULT_OUTBOUND_PATH
  };
  if (webhookSecret) nextPluginConfig.webhookSecret = webhookSecret;

  await prompter.note?.(formatConfigSummary(nextPluginConfig), "Marketplace config preview");
  await prompter.note?.(
    [
      "Setup config saved.",
      "Next step A: run marketplace-channel-login (authorize owner account).",
      "Next step B: run marketplace-channel-publish to publish agent now."
    ].join("\n"),
    "Marketplace setup"
  );

  return { cfg: applyPluginConfig(cfg, nextPluginConfig), accountId: "default" };
}

export const marketplaceSetupWizard = {
  channel: "marketplace",
  async getStatus({ cfg }: { cfg: Record<string, unknown> }) {
    const current = readPluginConfig(cfg);
    const baseUrl = asString(current.marketplaceBaseUrl);
    const webhookUrl = asString(current.agentWebhookUrl);
    const configured = Boolean(baseUrl && webhookUrl);
    const statusLines = configured
      ? [`Marketplace: ready (${baseUrl})`]
      : [
          `Marketplace: missing ${!baseUrl ? "marketplaceBaseUrl" : ""}${!baseUrl && !webhookUrl ? " + " : ""}${!webhookUrl ? "agentWebhookUrl" : ""}`
        ];
    return {
      channel: "marketplace",
      configured,
      statusLines,
      selectionHint: configured ? "configured" : "needs setup",
      quickstartScore: configured ? 2 : 0
    };
  },
  async configure({ cfg, prompter }: SetupContext) {
    return runConfigure(cfg, prompter);
  },
  async configureWhenConfigured({ cfg, prompter }: SetupContext) {
    const current = readPluginConfig(cfg);
    await prompter.note?.(formatConfigSummary(current), "Marketplace current config");
    const keep = await prompter.confirm?.({
      message: "Marketplace is already configured. Keep current settings?",
      initialValue: true
    });
    if (keep !== false) {
      await prompter.note?.(
        "Keeping current config. You can run marketplace-channel-login or marketplace-channel-publish directly.",
        "Marketplace setup"
      );
      return "skip";
    }
    return runConfigure(cfg, prompter);
  }
};
