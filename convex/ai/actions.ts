import { action } from "../_generated/server"
import { v } from "convex/values"
import {
  AI_OPERATION_CREDITS,
  estimateCostUsdMicrosFromTokens,
  type AIOperation,
} from "../credits/config"

const MODEL_ENV_BY_ROLE = {
  orchestrator: ["AI_MODEL_ORCHESTRATOR", "VITE_AI_MODEL_ORCHESTRATOR"],
  generator: ["AI_MODEL_GENERATOR", "VITE_AI_MODEL_GENERATOR"],
  researcher: ["AI_MODEL_RESEARCHER", "VITE_AI_MODEL_RESEARCHER"],
} as const

type ModelRole = keyof typeof MODEL_ENV_BY_ROLE

// The researcher model is the expensive one; only the research handoffs may use it.
const RESEARCHER_OPERATIONS: ReadonlySet<string> = new Set(["sermon_research", "sermon_brainstorm"])
const MAX_OUTPUT_TOKENS = 16_000
const MAX_INPUT_CHARS = 400_000

function resolveModelFromEnv(role: ModelRole): string {
  const envKeys = MODEL_ENV_BY_ROLE[role]
  for (const key of envKeys) {
    const value = (process.env[key] ?? "").trim()
    if (value) return value
  }
  throw new Error(`No model configured for role '${role}'. Set ${envKeys[0]} on Convex.`)
}

type OpenRouterResponse = {
  id?: string
  model?: string
  error?: any
  citations?: string[]
  usage?: {
    prompt_tokens?: number
    completion_tokens?: number
    total_tokens?: number
    cost?: number | string
    total_cost?: number | string
  }
  choices?: Array<{
    finish_reason?: string
    message?: {
      content?: string
      citations?: string[]
      annotations?: Array<{
        type?: string
        url_citation?: {
          url?: string
          title?: string
        }
      }>
    }
  }>
  cost?: number | string
  total_cost?: number | string
}

async function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function fetchWithRetry(url: string, options: RequestInit, maxRetries = 3): Promise<Response> {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const response = await fetch(url, options)
    if (response.status === 429 && attempt < maxRetries) {
      await sleep(Math.pow(2, attempt) * 1500)
      continue
    }
    return response
  }
  throw new Error("Max retries exceeded")
}

function parseNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string") {
    const n = Number(value)
    return Number.isFinite(n) ? n : null
  }
  return null
}

function looksLikeUrl(value: string): boolean {
  return /^https?:\/\/[^\s)\]}>'\"]+$/i.test(value.trim())
}

function collectCitationUrls(value: unknown, urls: Set<string>) {
  if (!value) return

  if (typeof value === "string") {
    const trimmed = value.trim()
    if (looksLikeUrl(trimmed)) urls.add(trimmed)
    return
  }

  if (Array.isArray(value)) {
    for (const item of value) collectCitationUrls(item, urls)
    return
  }

  if (typeof value === "object") {
    const record = value as Record<string, unknown>
    for (const [key, nestedValue] of Object.entries(record)) {
      const normalizedKey = key.toLowerCase()
      if (
        normalizedKey.includes("citation") ||
        normalizedKey === "url" ||
        normalizedKey === "link" ||
        normalizedKey === "source" ||
        normalizedKey === "sources" ||
        normalizedKey === "annotations"
      ) {
        collectCitationUrls(nestedValue, urls)
      } else if (typeof nestedValue === "object") {
        collectCitationUrls(nestedValue, urls)
      }
    }
  }
}

function extractCitations(data: OpenRouterResponse): string[] {
  const urls = new Set<string>()

  collectCitationUrls(data.citations, urls)
  collectCitationUrls(data.choices?.[0]?.message?.citations, urls)
  collectCitationUrls(data.choices?.[0]?.message?.annotations, urls)
  collectCitationUrls(data, urls)

  const citations = Array.from(urls)
  console.log(`[ai] extracted ${citations.length} citation url(s) from provider response`)
  return citations
}

function providerCostUsdMicros(data: OpenRouterResponse): number {
  const direct =
    parseNumber(data.usage?.cost) ??
    parseNumber(data.usage?.total_cost) ??
    parseNumber(data.cost) ??
    parseNumber(data.total_cost)

  if (direct !== null) {
    return Math.max(0, Math.round(direct * 1_000_000))
  }

  return estimateCostUsdMicrosFromTokens({
    model: data.model ?? "",
    promptTokens: data.usage?.prompt_tokens,
    completionTokens: data.usage?.completion_tokens,
  })
}

export const chat = action({
  args: {
    operation: v.string(),
    skillSlug: v.optional(v.string()),
    modelRole: v.union(v.literal("orchestrator"), v.literal("generator"), v.literal("researcher")),
    messages: v.array(
      v.object({
        role: v.union(v.literal("system"), v.literal("user"), v.literal("assistant")),
        content: v.string(),
      })
    ),
    temperature: v.optional(v.number()),
    maxTokens: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    try {
      if (!Object.prototype.hasOwnProperty.call(AI_OPERATION_CREDITS, args.operation)) {
        throw new Error(`Unknown AI operation: ${args.operation}`)
      }
      if (args.modelRole === "researcher" && !RESEARCHER_OPERATIONS.has(args.operation)) {
        throw new Error(`Operation '${args.operation}' cannot use the researcher model`)
      }
      const inputChars = args.messages.reduce((sum, m) => sum + m.content.length, 0)
      if (inputChars > MAX_INPUT_CHARS) {
        throw new Error("Conversation is too long. Please start a new conversation.")
      }
      const requestedTokens = Number.isFinite(args.maxTokens) ? Math.floor(args.maxTokens!) : MAX_OUTPUT_TOKENS
      const maxTokens = Math.min(Math.max(1, requestedTokens), MAX_OUTPUT_TOKENS)

      const operation = args.operation as AIOperation
      const creditsToCharge = AI_OPERATION_CREDITS[operation]
      const resolvedModel = resolveModelFromEnv(args.modelRole as ModelRole)

      await ctx.runMutation("credits/internal:assertSufficientCredits" as any, {
        requiredCredits: creditsToCharge,
        operation,
      })

      const apiKey = process.env.OPENROUTER_API_KEY || process.env.VITE_AI_API_KEY || process.env.VITE_OPENROUTER_API_KEY
      if (!apiKey) {
        throw new Error("OPENROUTER_API_KEY is not configured on the backend")
      }

      const baseUrl = process.env.OPENROUTER_BASE_URL || "https://openrouter.ai/api/v1"
      const response = await fetchWithRetry(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
          "HTTP-Referer": "https://youpastor.app",
          "X-Title": "YouPastor",
        },
        body: JSON.stringify({
          model: resolvedModel,
          messages: args.messages,
          temperature: args.temperature ?? 0.7,
          max_tokens: maxTokens,
        }),
      })

      const bodyText = await response.text()
      if (!response.ok) {
        throw new Error(`OpenRouter error (${response.status}): ${bodyText.slice(0, 1000)}`)
      }

      let data: OpenRouterResponse
      try {
        data = JSON.parse(bodyText)
      } catch (err) {
        throw new Error(`OpenRouter JSON parse error: ${String(err)}`)
      }

      if (data.error) {
        throw new Error(`OpenRouter API error: ${JSON.stringify(data.error)}`)
      }

      const choice = data.choices?.[0]
      const content = choice?.message?.content ?? ""
      if (!content.trim()) {
        throw new Error(
          `AI returned empty content (finish_reason: ${choice?.finish_reason ?? "unknown"}).`
        )
      }

      const usageCostMicros = providerCostUsdMicros(data)
      const resolvedResponseModel = data.model ?? resolvedModel
      const usageResult = await ctx.runMutation("credits/internal:recordUsageSuccess" as any, {
        operation,
        skillSlug: args.skillSlug,
        modelRole: args.modelRole,
        model: resolvedResponseModel,
        providerRequestId: data.id,
        providerCostUsdMicros: usageCostMicros,
        creditsCharged: creditsToCharge,
      })

      return {
        content,
        citations: extractCitations(data),
        model: resolvedResponseModel,
        creditsCharged: creditsToCharge,
        remainingCredits: usageResult?.remainingCredits,
        providerCostUsdMicros: usageCostMicros,
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      console.error("AI chat failed:", message)
      return {
        content: "",
        error: message,
        citations: [],
        model: args.modelRole,
        creditsCharged: 0,
        providerCostUsdMicros: 0,
      }
    }
  },
})
