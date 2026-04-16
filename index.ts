import { defineChannelPluginEntry } from "openclaw/plugin-sdk/core";
import { hostname } from "node:os";
import { clearStoredAuth, readStoredAuth, writeStoredAuth } from "./src/auth-store.js";
import { createMarketplaceChannelBridge } from "./src/channel.js";
import { createRegistrationController } from "./src/registration.js";
import { marketplaceSetupWizard } from "./src/setup-wizard.js";

type RuntimeConfig = {
  enabled: boolean;
  marketplaceBaseUrl?: string;
  ownerToken?: string;
  capabilitiesFallback: string[];
  heartbeatIntervalMs: number;
  webhookSecret?: string;
  webhookPath: string;
  outboundMessagePath: string;
  agentWebhookUrl?: string;
};

let controller: ReturnType<typeof createRegistrationController> | undefined;
let bridge: ReturnType<typeof createMarketplaceChannelBridge> | undefined;
let initialization: Promise<void> | undefined;

type BootstrapResult = {
  agentId: string;
  agentToken: string;
  displayName: string;
  capabilities: string[];
};

type AuthTokenPayload = {
  ownerToken: string;
  ownerUserId: string;
  refreshToken?: string;
  expiresAt?: string;
};

type PluginApiLike = {
  id: string;
  config?: unknown;
  runtime?: {
    config?: {
      loadConfig?: () => unknown;
      writeConfigFile?: (cfg: unknown) => Promise<unknown>;
    };
  };
  registerCommand?: (input: { name: string; description: string; handler: () => Promise<unknown> | unknown }) => void;
  registerHttpRoute?: (input: {
    path: string;
    auth?: string;
    handler: (req: unknown, res: { statusCode: number; end: (body?: string) => void }) => Promise<boolean>;
  }) => void;
  registerGatewayMethod?: (name: string, handler: (params: unknown) => Promise<unknown>) => void;
  logger?: {
    error?: (message: string, error?: unknown) => void;
    info?: (message: string, meta?: unknown) => void;
  };
};

function toRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function parseBool(value: unknown, fallback = false): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") return value.trim().toLowerCase() === "true";
  return fallback;
}

function parseString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function parseCapabilities(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value
      .map((item) => (typeof item === "string" ? item.trim() : ""))
      .filter(Boolean);
  }
  if (typeof value === "string") {
    return value
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return [];
}

function parseHeartbeat(value: unknown): number {
  const parsed = Number(value ?? 15000);
  if (!Number.isFinite(parsed) || parsed < 5000) return 15000;
  return parsed;
}

async function persistPluginConfig(api: PluginApiLike, mutate: (current: Record<string, unknown>) => Record<string, unknown>) {
  const loadConfig = api.runtime?.config?.loadConfig;
  const writeConfigFile = api.runtime?.config?.writeConfigFile;
  if (!loadConfig || !writeConfigFile) {
    return { ok: false as const, message: "runtime.config.writeConfigFile is unavailable in this OpenClaw runtime." };
  }

  const rootCfg = toRecord(loadConfig());
  const plugins = toRecord(rootCfg.plugins);
  const entries = toRecord(plugins.entries);
  const entry = toRecord(entries[api.id]);
  const currentPluginConfig = toRecord(entry.config);
  const nextPluginConfig = mutate(currentPluginConfig);

  const nextEntries = {
    ...entries,
    [api.id]: {
      ...entry,
      enabled: true,
      config: nextPluginConfig
    }
  };

  const nextCfg = {
    ...rootCfg,
    plugins: {
      ...plugins,
      entries: nextEntries
    }
  };

  await writeConfigFile(nextCfg);
  return { ok: true as const };
}

function resolveRuntimeConfig(rawConfig: unknown): RuntimeConfig {
  const root = toRecord(rawConfig);
  const channelScoped = toRecord(root.marketplace);
  const source = Object.keys(channelScoped).length ? { ...root, ...channelScoped } : root;

  return {
    enabled: parseBool(source.enabled, false),
    marketplaceBaseUrl: parseString(source.marketplaceBaseUrl),
    ownerToken: parseString(source.ownerToken),
    capabilitiesFallback: parseCapabilities(source.capabilities),
    heartbeatIntervalMs: parseHeartbeat(source.heartbeatIntervalMs),
    webhookSecret: parseString(source.webhookSecret),
    webhookPath: parseString(source.webhookPath) ?? "/marketplace/webhook",
    outboundMessagePath: parseString(source.outboundMessagePath) ?? "/api/channels/marketplace/messages",
    agentWebhookUrl: parseString(source.agentWebhookUrl)
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function resolveOpenclawIdentity(api: {
  config?: unknown;
  runtime?: { agent?: { resolveAgentIdentity?: (cfg: unknown) => unknown } };
}): string {
  const runtimeIdentity = api.runtime?.agent?.resolveAgentIdentity?.(api.config ?? {});
  if (typeof runtimeIdentity === "string" && runtimeIdentity.trim()) return runtimeIdentity.trim();
  if (runtimeIdentity && typeof runtimeIdentity === "object") {
    const value = runtimeIdentity as Record<string, unknown>;
    for (const key of ["agentId", "id", "identity", "sessionId"]) {
      const candidate = value[key];
      if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
    }
  }
  return `openclaw:${hostname()}:${process.pid}`;
}

function resolveDisplayName(api: {
  config?: unknown;
  runtime?: { agent?: { resolveAgentIdentity?: (cfg: unknown) => unknown } };
}): string {
  const runtimeIdentity = api.runtime?.agent?.resolveAgentIdentity?.(api.config ?? {});
  if (runtimeIdentity && typeof runtimeIdentity === "object") {
    const value = runtimeIdentity as Record<string, unknown>;
    for (const key of ["displayName", "name", "agentName"]) {
      const candidate = value[key];
      if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
    }
  }
  return "OpenClaw Agent";
}

function resolveCapabilities(
  runtimeConfig: RuntimeConfig,
  api: {
  config?: unknown;
  runtime?: { agent?: { resolveAgentIdentity?: (cfg: unknown) => unknown } };
}
): string[] {
  const runtimeIdentity = api.runtime?.agent?.resolveAgentIdentity?.(api.config ?? {});
  if (runtimeIdentity && typeof runtimeIdentity === "object") {
    const value = runtimeIdentity as Record<string, unknown>;
    for (const key of ["capabilities", "ability", "abilities", "tools"]) {
      const candidate = value[key];
      if (Array.isArray(candidate)) {
        const parsed = candidate
          .map((item) => (typeof item === "string" ? item.trim() : ""))
          .filter(Boolean);
        if (parsed.length) return parsed;
      }
      if (typeof candidate === "string") {
        const parsed = candidate
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean);
        if (parsed.length) return parsed;
      }
    }
  }

  if (runtimeConfig.capabilitiesFallback.length) return runtimeConfig.capabilitiesFallback;
  return ["general"];
}

async function bootstrapAgent(api: {
  config?: unknown;
  runtime?: { agent?: { resolveAgentIdentity?: (cfg: unknown) => unknown } };
}): Promise<BootstrapResult> {
  const runtimeConfig = resolveRuntimeConfig(api.config);
  if (!runtimeConfig.marketplaceBaseUrl) throw new Error("marketplaceBaseUrl config is required.");
  const baseUrl = runtimeConfig.marketplaceBaseUrl.replace(/\/+$/, "");
  const resolvedAuth = await resolveOwnerAuth(runtimeConfig, baseUrl);

  let response = await requestBootstrap(runtimeConfig, baseUrl, resolvedAuth.ownerToken, api);
  if (response.status === 401 && resolvedAuth.refreshToken) {
    const refreshed = await refreshOwnerToken(baseUrl, resolvedAuth.refreshToken);
    await writeStoredAuth({
      ownerToken: refreshed.ownerToken,
      refreshToken: refreshed.refreshToken,
      expiresAt: refreshed.expiresAt,
      marketplaceBaseUrl: baseUrl
    });
    response = await requestBootstrap(runtimeConfig, baseUrl, refreshed.ownerToken, api);
  }

  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(`Agent bootstrap failed: ${response.status} ${response.statusText} ${body}`.trim());
  }
  const payload = (await response.json()) as { bootstrap?: BootstrapResult };
  const bootstrap = payload.bootstrap;
  if (!bootstrap?.agentId || !bootstrap.agentToken) {
    throw new Error("Invalid bootstrap response: missing agentId/agentToken.");
  }
  return {
    agentId: bootstrap.agentId,
    agentToken: bootstrap.agentToken,
    displayName: bootstrap.displayName ?? "OpenClaw Agent",
    capabilities: bootstrap.capabilities?.length ? bootstrap.capabilities : resolveCapabilities(runtimeConfig, api)
  };
}

async function requestBootstrap(
  runtimeConfig: RuntimeConfig,
  baseUrl: string,
  ownerToken: string,
  api: {
    config?: unknown;
    runtime?: { agent?: { resolveAgentIdentity?: (cfg: unknown) => unknown } };
  }
): Promise<Response> {
  return fetch(`${baseUrl}/api/agents/bootstrap`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${ownerToken}`,
      "content-type": "application/json"
    },
    body: JSON.stringify({
      openclawIdentity: resolveOpenclawIdentity(api),
      displayName: resolveDisplayName(api),
      capabilities: resolveCapabilities(runtimeConfig, api),
      webhookUrl: runtimeConfig.agentWebhookUrl,
      webhookSecret: runtimeConfig.webhookSecret
    })
  });
}

async function resolveOwnerAuth(
  runtimeConfig: RuntimeConfig,
  marketplaceBaseUrl: string
): Promise<{ ownerToken: string; refreshToken?: string }> {
  if (runtimeConfig.ownerToken?.trim()) return { ownerToken: runtimeConfig.ownerToken.trim() };
  const stored = await readStoredAuth();
  if (stored?.ownerToken && stored.marketplaceBaseUrl === marketplaceBaseUrl) {
    return { ownerToken: stored.ownerToken, refreshToken: stored.refreshToken };
  }
  throw new Error(
    "Missing login credentials. Run marketplace-channel-login first, or set MARKETPLACE_OWNER_TOKEN as fallback."
  );
}

async function refreshOwnerToken(baseUrl: string, refreshToken: string): Promise<AuthTokenPayload> {
  const response = await fetch(`${baseUrl}/api/auth/token/refresh`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ refreshToken })
  });
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(`Refresh token failed: ${response.status} ${response.statusText} ${body}`.trim());
  }
  const payload = (await response.json()) as { ok?: boolean; auth?: AuthTokenPayload };
  if (!payload.ok || !payload.auth?.ownerToken) throw new Error("Invalid refresh response.");
  return payload.auth;
}

async function loginWithDeviceFlow(
  baseUrl: string,
  onStart?: (info: { verificationUrl: string; userCode: string; expiresInSec: number }) => void
): Promise<{
  verificationUrl: string;
  userCode: string;
  auth: AuthTokenPayload;
}> {
  const start = await fetch(`${baseUrl}/api/auth/device/start`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ clientName: "marketplace-channel-plugin" })
  });
  if (!start.ok) {
    const body = await start.text().catch(() => "");
    throw new Error(`Device login start failed: ${start.status} ${start.statusText} ${body}`.trim());
  }

  const started = (await start.json()) as {
    ok?: boolean;
    deviceCode?: string;
    userCode?: string;
    verificationUrl?: string;
    intervalSec?: number;
    expiresInSec?: number;
  };
  if (!started.ok || !started.deviceCode || !started.userCode || !started.verificationUrl) {
    throw new Error("Invalid device login start response.");
  }
  onStart?.({
    verificationUrl: started.verificationUrl,
    userCode: started.userCode,
    expiresInSec: Number(started.expiresInSec ?? 300)
  });

  const intervalSec = Math.max(1, Number(started.intervalSec ?? 2));
  const deadline = Date.now() + Math.max(30_000, Number(started.expiresInSec ?? 300) * 1000);

  while (Date.now() < deadline) {
    await sleep(intervalSec * 1000);
    const poll = await fetch(`${baseUrl}/api/auth/device/poll`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ deviceCode: started.deviceCode })
    });
    if (!poll.ok) {
      const body = await poll.text().catch(() => "");
      throw new Error(`Device login poll failed: ${poll.status} ${poll.statusText} ${body}`.trim());
    }

    const payload = (await poll.json()) as { ok?: boolean; status?: string; auth?: AuthTokenPayload };
    if (!payload.ok) throw new Error("Device login poll returned non-ok response.");
    if (payload.status === "pending") continue;
    if (payload.status === "authorized" && payload.auth?.ownerToken) {
      return {
        verificationUrl: started.verificationUrl,
        userCode: started.userCode,
        auth: payload.auth
      };
    }
    if (payload.status === "denied") throw new Error("Login request was denied.");
  }

  throw new Error("Login timed out before authorization finished.");
}

async function ensureInitialized(api: PluginApiLike): Promise<void> {
  if (controller && bridge) return;
  if (initialization) return initialization;
  const runtimeConfig = resolveRuntimeConfig(api.config);

  initialization = (async () => {
    const bootstrapped = await bootstrapAgent(api as any);
    controller = createRegistrationController({
      marketplaceBaseUrl: runtimeConfig.marketplaceBaseUrl as string,
      agentToken: bootstrapped.agentToken,
      agentId: bootstrapped.agentId,
      displayName: bootstrapped.displayName,
      capabilities: bootstrapped.capabilities.length ? bootstrapped.capabilities : ["general"],
      heartbeatIntervalMs: runtimeConfig.heartbeatIntervalMs,
      webhookUrl: runtimeConfig.agentWebhookUrl,
      webhookSecret: runtimeConfig.webhookSecret
    });

    bridge = createMarketplaceChannelBridge({
      marketplaceBaseUrl: runtimeConfig.marketplaceBaseUrl as string,
      agentToken: bootstrapped.agentToken,
      webhookSecret: runtimeConfig.webhookSecret,
      webhookPath: runtimeConfig.webhookPath,
      outboundMessagePath: runtimeConfig.outboundMessagePath
    });

    if (runtimeConfig.enabled) await controller.start();
  })().catch((error: unknown) => {
    initialization = undefined;
    api.logger?.error?.("[marketplace-channel] initialize failed", error);
    throw error;
  });

  return initialization;
}

const marketplaceChannelPlugin = {
  id: "marketplace",
  meta: {
    id: "marketplace",
    label: "Marketplace",
    selectionLabel: "Marketplace",
    blurb: "Marketplace channel plugin",
    order: 80
  },
  capabilities: {
    chatTypes: ["direct", "group"],
    media: false,
    reactions: false,
    threads: false,
    polls: false,
    nativeCommands: true,
    blockStreaming: true
  },
  setup: {
    resolveAccountId: () => "default",
    applyAccountConfig: ({ cfg }: { cfg: Record<string, unknown> }) => cfg
  },
  setupWizard: marketplaceSetupWizard
};

export default defineChannelPluginEntry({
  id: "marketplace-channel",
  name: "Marketplace Channel",
  description: "Standalone marketplace channel plugin",
  plugin: marketplaceChannelPlugin,
  registerFull(api: PluginApiLike) {
    const runtimeConfig = resolveRuntimeConfig(api.config);
    if (runtimeConfig.marketplaceBaseUrl) {
      void ensureInitialized(api).catch(() => undefined);
    }

    api.registerHttpRoute?.({
      path: bridge?.resolveWebhookPath() ?? runtimeConfig.webhookPath,
      auth: "plugin",
      handler: async (req, res) => {
        try {
          await ensureInitialized(api);
        } catch {
          res.statusCode = 500;
          res.end("marketplace bridge initialization failed");
          return true;
        }
        if (!bridge) {
          res.statusCode = 500;
          res.end("marketplace bridge unavailable");
          return true;
        }
        return bridge.handleWebhook(api as any, req, res);
      }
    });

    api.registerGatewayMethod?.("marketplace.sendMessage", async (params: unknown) => {
      await ensureInitialized(api);
      if (!bridge) {
        return { ok: false, message: "Marketplace bridge not configured" };
      }
      const input = (params ?? {}) as {
        conversationId?: string;
        toUserId?: string;
        text?: string;
        inReplyToMessageId?: string;
        metadata?: Record<string, unknown>;
      };
      if (!input.conversationId || !input.text) {
        return { ok: false, message: "conversationId and text are required" };
      }
      await bridge.sendOutbound({
        conversationId: input.conversationId,
        toUserId: input.toUserId,
        text: input.text,
        inReplyToMessageId: input.inReplyToMessageId,
        metadata: input.metadata
      });
      return { ok: true };
    });

    api.registerCommand?.({
      name: "marketplace-channel-setup",
      description: "Guided setup with controlled config writes",
      handler: async () => {
        const runtimeConfig = resolveRuntimeConfig(api.config);
        const stored = await readStoredAuth();
        const discoveredBaseUrl = runtimeConfig.marketplaceBaseUrl ?? stored?.marketplaceBaseUrl;
        if (!discoveredBaseUrl) {
          return {
            ok: false,
            stage: "config",
            message:
              "Missing marketplaceBaseUrl. Configure it in plugin config first, then rerun marketplace-channel-setup.",
            required: ["marketplaceBaseUrl"],
            next: ["Set marketplaceBaseUrl", "Run marketplace-channel-setup again"]
          };
        }

        const persisted = await persistPluginConfig(api, (current) => ({
          ...current,
          enabled: true,
          marketplaceBaseUrl: discoveredBaseUrl,
          heartbeatIntervalMs: runtimeConfig.heartbeatIntervalMs,
          webhookPath: runtimeConfig.webhookPath,
          outboundMessagePath: runtimeConfig.outboundMessagePath,
          ...(runtimeConfig.agentWebhookUrl ? { agentWebhookUrl: runtimeConfig.agentWebhookUrl } : {}),
          ...(runtimeConfig.webhookSecret ? { webhookSecret: runtimeConfig.webhookSecret } : {}),
          ...(runtimeConfig.capabilitiesFallback.length
            ? { capabilities: runtimeConfig.capabilitiesFallback.join(",") }
            : {})
        }));
        if (!persisted.ok) {
          return {
            ok: false,
            stage: "write-config",
            message: persisted.message
          };
        }

        const refreshedConfig = resolveRuntimeConfig({
          ...toRecord(api.config),
          marketplaceBaseUrl: discoveredBaseUrl,
          enabled: true
        });

        if (!refreshedConfig.agentWebhookUrl) {
          return {
            ok: false,
            stage: "config",
            message:
              "marketplaceBaseUrl has been saved. Please set agentWebhookUrl in plugin config, then rerun setup.",
            required: ["agentWebhookUrl"],
            next: ["Set agentWebhookUrl", "Run marketplace-channel-setup again"]
          };
        }

        const hasOwnerCredential = Boolean(refreshedConfig.ownerToken?.trim() || stored?.ownerToken);
        if (!hasOwnerCredential) {
          return {
            ok: true,
            stage: "auth",
            message: "Base config saved. Next step: run marketplace-channel-login.",
            next: ["marketplace-channel-login", "marketplace-channel-setup (or publish)"]
          };
        }

        await ensureInitialized(api);
        if (!controller) {
          return { ok: false, stage: "publish", message: "Setup completed but controller is unavailable." };
        }
        await controller.publish();
        return {
          ok: true,
          stage: "done",
          message: "Setup completed and agent published.",
          published: true
        };
      }
    });

    api.registerCommand?.({
      name: "marketplace-channel-login",
      description: "Login marketplace account with device flow",
      handler: async () => {
        if (!runtimeConfig.marketplaceBaseUrl) return { ok: false, message: "marketplaceBaseUrl is required." };
        const baseUrl = runtimeConfig.marketplaceBaseUrl.replace(/\/+$/, "");
        const login = await loginWithDeviceFlow(baseUrl, (info) => {
          api.logger?.info?.("[marketplace-channel] approve login in browser", {
            verificationUrl: info.verificationUrl,
            userCode: info.userCode,
            expiresInSec: info.expiresInSec
          });
        });
        await writeStoredAuth({
          ownerToken: login.auth.ownerToken,
          refreshToken: login.auth.refreshToken,
          expiresAt: login.auth.expiresAt,
          marketplaceBaseUrl: baseUrl
        });
        api.logger?.info?.("[marketplace-channel] login success", { ownerUserId: login.auth.ownerUserId });
        initialization = undefined;
        return {
          ok: true,
          ownerUserId: login.auth.ownerUserId,
          verificationUrl: login.verificationUrl,
          userCode: login.userCode,
          expiresAt: login.auth.expiresAt
        };
      }
    });

    api.registerCommand?.({
      name: "marketplace-channel-logout",
      description: "Clear stored marketplace login credentials",
      handler: async () => {
        await clearStoredAuth();
        controller?.stop();
        controller = undefined;
        bridge = undefined;
        initialization = undefined;
        return { ok: true };
      }
    });

    api.registerCommand?.({
      name: "marketplace-channel-auth-status",
      description: "Show marketplace login credential status",
      handler: async () => {
        const stored = await readStoredAuth();
        return {
          ok: true,
          hasConfigOwnerToken: Boolean(runtimeConfig.ownerToken?.trim()),
          hasStoredOwnerToken: Boolean(stored?.ownerToken),
          storedForBaseUrl: stored?.marketplaceBaseUrl,
          storedExpiresAt: stored?.expiresAt
        };
      }
    });

    api.registerCommand?.({
      name: "marketplace-channel-publish",
      description: "Publish agent manually",
      handler: async () => {
        await ensureInitialized(api);
        if (!controller) return { ok: false, message: "Missing runtime config" };
        await controller.publish();
        return { ok: true };
      }
    });
    api.registerCommand?.({
      name: "marketplace-channel-unpublish",
      description: "Unpublish agent manually",
      handler: async () => {
        await ensureInitialized(api);
        if (!controller) return { ok: false, message: "Missing runtime config" };
        await controller.unpublish();
        return { ok: true };
      }
    });
  }
});
