import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { Readable } from "node:stream";

export type MarketplaceChannelConfig = {
  marketplaceBaseUrl: string;
  agentToken: string;
  webhookPath: string;
  webhookSecret?: string;
  outboundMessagePath: string;
};

type InboundMessage = {
  messageId?: string;
  conversationId: string;
  userId: string;
  text: string;
  metadata?: Record<string, unknown>;
};

type OutboundMessage = {
  conversationId: string;
  toUserId?: string;
  text: string;
  inReplyToMessageId?: string;
  routeSessionId?: string;
  metadata?: Record<string, unknown>;
};

type RouteState = {
  sessionId: string;
  lastInboundMessageId?: string;
  lastOutboundMessageId?: string;
  userId: string;
};

type PluginApi = {
  config?: unknown;
  runtime?: {
    agent?: {
      resolveAgentDir?: (cfg: unknown) => string;
      resolveAgentWorkspaceDir?: (cfg: unknown) => string;
      resolveAgentTimeoutMs?: (cfg: unknown) => number;
      runEmbeddedAgent?: (input: Record<string, unknown>) => Promise<unknown>;
      session?: {
        resolveSessionFilePath?: (cfg: unknown, sessionId: string) => string;
      };
    };
  };
  logger?: {
    info?: (message: string, meta?: unknown) => void;
    warn?: (message: string, meta?: unknown) => void;
    error?: (message: string, meta?: unknown) => void;
  };
};

function normalizeBaseUrl(url: string): string {
  return url.replace(/\/+$/, "");
}

function toSessionId(conversationId: string): string {
  const digest = createHash("sha256").update(conversationId).digest("hex").slice(0, 16);
  return `marketplace:${digest}`;
}

async function readJsonBody(req: unknown): Promise<unknown> {
  const stream = req as Readable;
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

function extractReplyText(result: unknown): string {
  if (!result || typeof result !== "object") return "Processed.";
  const value = result as Record<string, unknown>;

  const direct = value.text ?? value.outputText ?? value.message;
  if (typeof direct === "string" && direct.trim()) return direct;

  const content = value.content;
  if (Array.isArray(content)) {
    const joined = content
      .map((item) => {
        if (!item || typeof item !== "object") return "";
        const text = (item as Record<string, unknown>).text;
        return typeof text === "string" ? text : "";
      })
      .filter(Boolean)
      .join("\n");
    if (joined) return joined;
  }

  return "Processed.";
}

export function createMarketplaceChannelBridge(config: MarketplaceChannelConfig) {
  const routeStates = new Map<string, RouteState>();

  async function call(path: string, body: Record<string, unknown>): Promise<unknown> {
    const response = await fetch(`${normalizeBaseUrl(config.marketplaceBaseUrl)}${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${config.agentToken}`,
        "content-type": "application/json"
      },
      body: JSON.stringify(body)
    });
    if (!response.ok) {
      const bodyText = await response.text().catch(() => "");
      throw new Error(
        `Marketplace API ${path} failed: ${response.status} ${response.statusText} ${bodyText}`.trim()
      );
    }
    const text = await response.text().catch(() => "");
    if (!text) return {};
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return { raw: text };
    }
  }

  async function sendOutbound(message: OutboundMessage): Promise<unknown> {
    return call(config.outboundMessagePath, {
      channelId: "marketplace",
      conversationId: message.conversationId,
      toUserId: message.toUserId,
      text: message.text,
      inReplyToMessageId: message.inReplyToMessageId,
      routeSessionId: message.routeSessionId,
      metadata: message.metadata ?? {}
    });
  }

  async function routeToAgent(api: PluginApi, inbound: InboundMessage, sessionId: string): Promise<string> {
    const cfg = api.config ?? {};
    const agentRuntime = api.runtime?.agent;
    if (!agentRuntime?.runEmbeddedAgent || !agentRuntime.resolveAgentDir || !agentRuntime.resolveAgentWorkspaceDir) {
      return "Channel received the message, but runtime.agent is unavailable.";
    }

    const agentDir = agentRuntime.resolveAgentDir(cfg);
    const sessionFile =
      agentRuntime.session?.resolveSessionFilePath?.(cfg, sessionId) ??
      join(agentDir, "sessions", `${sessionId}.jsonl`);

    const result = await agentRuntime.runEmbeddedAgent({
      sessionId,
      runId: randomUUID(),
      sessionFile,
      workspaceDir: agentRuntime.resolveAgentWorkspaceDir(cfg),
      timeoutMs: agentRuntime.resolveAgentTimeoutMs?.(cfg) ?? 600000,
      prompt: inbound.text
    });

    return extractReplyText(result);
  }

  function verifyWebhookSecret(headers: Record<string, string | string[] | undefined>): boolean {
    if (!config.webhookSecret) return true;
    const headerValue = headers["x-marketplace-signature"];
    const signature = Array.isArray(headerValue) ? headerValue[0] : headerValue;
    return signature === config.webhookSecret;
  }

  async function handleWebhook(api: PluginApi, req: unknown, res: { statusCode: number; end: (body?: string) => void }) {
    const requestLike = req as {
      headers?: Record<string, string | string[] | undefined>;
      method?: string;
      url?: string;
    };
    const headers = requestLike.headers ?? {};

    if (!verifyWebhookSecret(headers)) {
      res.statusCode = 401;
      res.end("invalid signature");
      return true;
    }

    const body = (await readJsonBody(req)) as Partial<InboundMessage>;
    if (!body.conversationId || !body.userId || !body.text) {
      res.statusCode = 400;
      res.end("invalid payload");
      return true;
    }

    const inbound: InboundMessage = {
      conversationId: body.conversationId,
      userId: body.userId,
      text: body.text,
      messageId: body.messageId,
      metadata: body.metadata
    };

    const sessionId = toSessionId(inbound.conversationId);
    const routeKey = inbound.conversationId;
    const routeState: RouteState = {
      sessionId,
      userId: inbound.userId,
      lastInboundMessageId: inbound.messageId,
      lastOutboundMessageId: routeStates.get(routeKey)?.lastOutboundMessageId
    };
    routeStates.set(routeKey, routeState);

    try {
      const replyText = await routeToAgent(api, inbound, sessionId);
      const outboundResponse = (await sendOutbound({
        conversationId: inbound.conversationId,
        toUserId: inbound.userId,
        text: replyText,
        inReplyToMessageId: inbound.messageId,
        routeSessionId: sessionId,
        metadata: { source: "openclaw-marketplace-channel" }
      })) as Record<string, unknown>;

      routeStates.set(routeKey, {
        ...routeState,
        lastOutboundMessageId:
          typeof outboundResponse.messageId === "string" ? outboundResponse.messageId : routeState.lastOutboundMessageId
      });
      api.logger?.info?.("marketplace inbound handled", {
        conversationId: inbound.conversationId,
        sessionId
      });
    } catch (error) {
      api.logger?.error?.("marketplace inbound route failed", error);
      res.statusCode = 500;
      res.end("failed");
      return true;
    }

    res.statusCode = 200;
    res.end("ok");
    return true;
  }

  return {
    handleWebhook,
    sendOutbound,
    resolveWebhookPath() {
      return config.webhookPath.startsWith("/") ? config.webhookPath : `/${config.webhookPath}`;
    }
  };
}
