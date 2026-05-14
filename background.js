// Background service worker owns all AI API calls.
// This keeps API keys out of popup/content scripts.

const CONFIG = {
  // Set your keys locally before loading the unpacked extension; do not commit real keys.
  API_KEY: "YOUR_GEMINI_API_KEY",
  HF_API_KEY: "YOUR_HF_API_KEY",
  HF_MODEL: "mistralai/Mistral-7B-Instruct-v0.2",
  // Try multiple router models in order until one is supported
  // by the providers enabled on the user's HF account.
  HF_ROUTER_MODELS: [
    "mistralai/Mistral-7B-Instruct-v0.2",
    "meta-llama/Llama-3.1-8B-Instruct",
    "Qwen/Qwen2.5-7B-Instruct",
    "HuggingFaceH4/zephyr-7b-beta",
    "microsoft/Phi-3.5-mini-instruct"
  ],
  // We'll auto-select a supported model from ListModels.
  // These are preferred if available for generateContent.
  // Prefer 1.5 models first; some projects have 0 quota on 2.0 free tier.
  PREFERRED_MODELS: ["gemini-1.5-flash", "gemini-1.5-pro", "gemini-2.0-flash"],
  MAX_TRANSCRIPT_CHARS: 10000
};

const analysisCacheByUrl = new Map();
const inFlightByUrl = new Map();
const isProcessingByUrl = new Map();
const errorCacheByUrl = new Map(); // url -> { message, savedAt }
const ERROR_TTL_MS = 60 * 1000;

let cachedSupportedModelName = "";
let activeAbortController = null;
let activeAbortVideoUrl = "";

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "YOUTUBE_COPILOT_ABORT_ACTIVE_ANALYSIS") {
    if (activeAbortController) {
      activeAbortController.abort();
      activeAbortController = null;
      activeAbortVideoUrl = "";
    }
    sendResponse({ ok: true });
    return true;
  }

  if (message?.type !== "YOUTUBE_COPILOT_ANALYZE_TRANSCRIPT") {
    return;
  }

  const { url, videoUrl, title, transcript, channelInfo } = message.payload || {};
  const resolvedVideoUrl = videoUrl || url;

  analyzeWithCache({ url: resolvedVideoUrl, title, transcript, channelInfo })
    .then((aiAnalysis) =>
      sendResponse({
        ok: true,
        data: {
          videoUrl: resolvedVideoUrl,
          analysis: aiAnalysis
        }
      })
    )
    .catch((error) => {
      console.error("[YouTube Copilot][background] Gemini analysis failed:", error);
      sendResponse({ ok: false, error: error?.message || "Could not analyze transcript." });
    });

  return true;
});

async function analyzeWithCache({ url, title, transcript, channelInfo }) {
  const transcriptText = typeof transcript === "string" ? transcript.trim() : "";
  const trimmedTranscript = transcriptText.slice(0, CONFIG.MAX_TRANSCRIPT_CHARS);
  if (!url || !title || !transcriptText) {
    throw new Error("Missing transcript payload.");
  }

  const cachedError = getCachedError(url);
  if (cachedError) {
    console.log("AI request skipped (cached error)", url);
    throw new Error(cachedError);
  }

  if (analysisCacheByUrl.has(url)) {
    console.log("AI request skipped (cache hit)", url);
    return analysisCacheByUrl.get(url);
  }

  // If same video is already processing, do not start another request.
  if (isProcessingByUrl.get(url)) {
    console.log("AI request blocked (already processing)", url);
    return inFlightByUrl.get(url);
  }

  console.log("AI request started", url);
  isProcessingByUrl.set(url, true);
  // Cancel previous in-flight request if user moved to another video.
  if (activeAbortController && activeAbortVideoUrl && activeAbortVideoUrl !== url) {
    console.log("[YouTube Copilot][background] Aborting previous request for:", activeAbortVideoUrl);
    activeAbortController.abort();
  }

  const controller = new AbortController();
  activeAbortController = controller;
  activeAbortVideoUrl = url;

  const promise = getAIResponse({
    url,
    title,
    transcript: trimmedTranscript,
    channelInfo,
    signal: controller.signal
  })
    .then((result) => {
      analysisCacheByUrl.set(url, result);
      console.log("AI request completed", url);
      return result;
    })
    .catch((error) => {
      // Cache quota/config errors briefly to avoid rapid re-tries from popup refresh.
      const message = error?.message || "Could not analyze transcript.";
      if (message.includes("Quota") || message.includes("RESOURCE_EXHAUSTED") || message.includes("429")) {
        setCachedError(url, message);
      }
      throw error;
    })
    .finally(() => inFlightByUrl.delete(url));

  inFlightByUrl.set(url, promise);
  try {
    return await promise;
  } finally {
    isProcessingByUrl.set(url, false);
    if (activeAbortVideoUrl === url) {
      activeAbortController = null;
      activeAbortVideoUrl = "";
    }
  }
}

/**
 * Dual-provider fallback:
 * 1) Gemini (primary)
 * 2) Hugging Face (fallback)
 */
async function getAIResponse({ url, title, transcript, channelInfo, signal }) {
  try {
    return await analyzeTranscriptSingleRequest({ url, title, transcript, channelInfo, signal });
  } catch (error) {
    if (error?.name === "AbortError") {
      throw error;
    }
    console.warn("Gemini failed, switching to Hugging Face", error);
    console.log("Calling Hugging Face fallback");
    const hfRaw = await sendHuggingFaceRequest(
      buildAnalysisPrompt({ title, url, transcript, channelInfo }),
      signal
    );
    console.log("HF response received");
    return parseAnalysis(hfRaw, { channelInfo, title, transcript });
  }
}

function getCachedError(url) {
  const entry = errorCacheByUrl.get(url);
  if (!entry) {
    return "";
  }
  if (Date.now() - entry.savedAt > ERROR_TTL_MS) {
    errorCacheByUrl.delete(url);
    return "";
  }
  return entry.message;
}

function setCachedError(url, message) {
  errorCacheByUrl.set(url, { message, savedAt: Date.now() });
}

async function analyzeTranscriptSingleRequest({ url, title, transcript, channelInfo, signal }) {
  if (!CONFIG.API_KEY || CONFIG.API_KEY === "YOUR_GEMINI_API_KEY") {
    throw new Error("AI not configured");
  }

  console.log("[YouTube Copilot][background] Single request transcript length:", transcript.length);
  const finalRaw = await sendGeminiRequest(
    buildAnalysisPrompt({ title, url, transcript, channelInfo }),
    signal
  );
  return parseAnalysis(finalRaw, { channelInfo, title, transcript });
}

function buildAnalysisPrompt({ title, url, transcript, channelInfo }) {
  const normalizedChannel = {
    name: channelInfo?.name || "Unknown channel",
    description: channelInfo?.description || "not available",
    categoryHint: channelInfo?.category || "Entertainment"
  };
  return `
Analyze this YouTube video data and return:
- summary (5 bullet points)
- score (1-10)
- audience label (short, human readable)
- channel intelligence card fields
- what viewers are saying (3-5 concise bullets from comment trends)
- cultural context & influence (general, safe, no unverified specific claims)
- why this format exists (audience behavior + platform logic)
- viewer fit and final verdict
- confidence + evidence
- 3 key moments worth watching with timestamps

Title: ${title}
URL: ${url}
Channel metadata:
${JSON.stringify(normalizedChannel)}

Important rules:
- Channel Type must follow the channel metadata first.
- Use "Educational" ONLY when channel name/description clearly indicates academic/tutorial/lecture content.
- For clip/movie/action channels, use "Entertainment".
- Do not infer creator intent emotionally; classify neutral content style only.
- Keep cultural claims general. Do NOT claim specific songs/creators caused trends unless explicitly verified.
- Avoid historical specifics that cannot be verified from provided text.
- Replace generic difficulty labels with dynamic "Audience Type".
- Never return Beginner/Intermediate/Advanced.
- Use context-aware audience labels from content category cues, e.g.:
  - Music: Punjabi music fans / Hip-hop listeners / Pop music audience / EDM lovers / Casual listeners
  - Educational: Tech learners / Developers / Students / AI/ML enthusiasts
  - Comedy: Meme audience / Casual entertainment viewers / Viral content consumers
  - Podcast: Long-form discussion audience / Knowledge seekers / Philosophy / debate listeners
  - News: Current affairs audience / Information seekers / Industry professionals
Transcript:
${transcript}

Return ONLY JSON:
{
  "summary": ["bullet1", "bullet2", "bullet3", "bullet4", "bullet5"],
  "score": 7,
  "audience": "Music fans",
  "viewerInsights": [
    "insight 1",
    "insight 2",
    "insight 3"
  ],
  "channelIntelligence": {
    "channelType": "Educational",
    "contentStyle": "Structured lecture with examples",
    "audienceType": "AI/ML enthusiasts",
    "intent": "Learning",
    "clickbaitRisk": "Low",
    "context": "Neutral one-sentence context about creator style and video framing."
  },
  "culturalContext": {
    "industryUse": "How this format is used in media industry (general).",
    "culturalRole": "Role this content type plays in culture (general).",
    "impactPattern": "Typical impact pattern without specific unverified claims."
  },
  "formatPurpose": {
    "purpose": "Why creators make this format on YouTube.",
    "audienceBehavior": "How audiences typically consume/react to this format."
  },
  "viewerFit": "Who this video format is best suited for in neutral terms.",
  "verdict": "Worth watching for viewers seeking short entertainment clips.",
  "confidence": {
    "overall": 78,
    "transcript": "high",
    "comments": "medium",
    "metadata": "high"
  },
  "evidence": [
    "Reason 1 based on transcript",
    "Reason 2 based on comment trend",
    "Reason 3 based on title/channel context"
  ],
  "keyMoments": [
    { "time": "00:45", "reason": "Strong hook or central claim starts here." },
    { "time": "02:10", "reason": "Most informative or entertaining section." },
    { "time": "04:05", "reason": "Concise takeaway or climax moment." }
  ]
}
`.trim();
}

async function sendHuggingFaceRequest(promptText, signal) {
  if (!CONFIG.HF_API_KEY || CONFIG.HF_API_KEY === "YOUR_HF_API_KEY") {
    throw new Error("Hugging Face not configured");
  }

  // Hugging Face has two common Inference API routes:
  // 1) /models/<model>
  // 2) /pipeline/<task>/<model>
  // Some environments return an HTML 404 on (1), so we retry with (2).
  const primaryEndpoint = `https://api-inference.huggingface.co/models/${CONFIG.HF_MODEL}`;
  const fallbackEndpoint = `https://api-inference.huggingface.co/pipeline/text-generation/${CONFIG.HF_MODEL}`;
  const payload = {
    inputs: promptText,
    options: { wait_for_model: true }
  };

  console.log("[YouTube Copilot][background] Hugging Face request URL:", primaryEndpoint);

  const response = await fetch(primaryEndpoint, {
    method: "POST",
    signal,
    headers: {
      Authorization: `Bearer ${CONFIG.HF_API_KEY}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(payload)
  });

  if (!response.ok) {
    const errorBody = await response.text();
    const contentType = response.headers.get("content-type") || "";
    console.error("[YouTube Copilot][background] HF primary response url:", response.url);
    console.error("[YouTube Copilot][background] HF primary response content-type:", contentType);
    console.error("[YouTube Copilot][background] Hugging Face error body:", errorBody);

    // If we got the common HTML "Cannot POST /models/..." response, retry with pipeline endpoint.
    if (response.status === 404 && contentType.includes("text/html")) {
      console.warn("[YouTube Copilot][background] HF primary 404 HTML. Retrying pipeline endpoint.");
      console.log("[YouTube Copilot][background] Hugging Face request URL:", fallbackEndpoint);

      const retry = await fetch(fallbackEndpoint, {
        method: "POST",
        signal,
        headers: {
          Authorization: `Bearer ${CONFIG.HF_API_KEY}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify(payload)
      });

      if (!retry.ok) {
        const retryBody = await retry.text();
        console.error("[YouTube Copilot][background] HF retry response url:", retry.url);
        console.error("[YouTube Copilot][background] Hugging Face retry error body:", retryBody);
        console.warn("[YouTube Copilot][background] HF pipeline failed. Retrying router endpoint.");
        return await sendHuggingFaceRouterRequest(promptText, signal);
      }

      const retryData = await retry.json();
      console.log("[YouTube Copilot][background] HF retry response JSON:", retryData);

      const retryGenerated =
        (Array.isArray(retryData) && (retryData[0]?.generated_text || retryData[0]?.generated_texts?.[0])) ||
        retryData?.generated_text ||
        retryData?.generated_texts?.[0] ||
        "";

      if (!retryGenerated) {
        throw new Error("Hugging Face returned empty response.");
      }

      return retryGenerated;
    }

    // Non-HTML errors can still be retried on router endpoint.
    console.warn("[YouTube Copilot][background] HF primary non-OK. Retrying router endpoint.");
    return await sendHuggingFaceRouterRequest(promptText, signal);
  }

  const data = await response.json();
  console.log("[YouTube Copilot][background] HF response JSON:", data);
  const generated =
    (Array.isArray(data) && data[0]?.generated_text) ||
    data?.generated_text ||
    "";

  if (!generated) {
    throw new Error("Hugging Face returned empty response.");
  }

  return generated;
}

async function sendHuggingFaceRouterRequest(promptText, signal) {
  const endpoint = "https://router.huggingface.co/v1/chat/completions";

  console.log("[YouTube Copilot][background] Hugging Face router URL:", endpoint);

  let lastError = "";

  for (const modelName of CONFIG.HF_ROUTER_MODELS) {
    const payload = {
      model: modelName,
      messages: [
        { role: "system", content: "Return only valid JSON." },
        { role: "user", content: promptText }
      ],
      temperature: 0.3
    };

    console.log("[YouTube Copilot][background] HF router model attempt:", modelName);

    const response = await fetch(endpoint, {
      method: "POST",
    signal,
      headers: {
        Authorization: `Bearer ${CONFIG.HF_API_KEY}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(payload)
    });

    if (!response.ok) {
      const errorBody = await response.text();
      console.error("[YouTube Copilot][background] HF router error body:", errorBody);
      lastError = `model=${modelName} status=${response.status} body=${errorBody}`;

      // If model/provider is unsupported, try the next model.
      if (
        response.status === 400 &&
        errorBody.includes("not supported by any provider you have enabled")
      ) {
        continue;
      }

      throw new Error(`Hugging Face request failed: ${response.status} ${errorBody}`);
    }

    const data = await response.json();
    const content = data?.choices?.[0]?.message?.content || "";
    if (content) {
      return content;
    }

    lastError = `model=${modelName} returned empty content`;
  }

  throw new Error(
    `Hugging Face router could not find a supported model. ${lastError}`
  );
}

async function sendGeminiRequest(promptText, signal) {
  // Use v1 + auto-discovered model that supports generateContent.
  const modelName = await getSupportedModelName();
  const endpoint =
    `https://generativelanguage.googleapis.com/v1/models/${modelName}:generateContent?key=${CONFIG.API_KEY}`;

  const payload = {
    contents: [
      {
        parts: [{ text: promptText }]
      }
    ]
  };

  console.log("[YouTube Copilot][background] Gemini request URL:", endpoint);
  console.log("[YouTube Copilot][background] Gemini model in use:", modelName);
  console.log("[YouTube Copilot][background] Gemini request payload:", payload);

  const response = await fetch(endpoint, {
    method: "POST",
    signal,
    headers: {
      "Content-Type": "application/json"
    },
    body: JSON.stringify(payload)
  });

  console.log("[YouTube Copilot][background] Gemini response status:", response.status);

  if (!response.ok) {
    const errorBody = await response.text();
    console.error("[YouTube Copilot][background] Gemini error response body:", errorBody);
    // If Gemini asks us to retry after a delay, do it once.
    if (response.status === 429) {
      const retryMs = parseRetryDelayMs(errorBody);
      const delayMs = retryMs || 25000;
      console.warn("[YouTube Copilot][background] Gemini 429. Retrying after ms:", delayMs);
      await delay(delayMs);

      const retryResponse = await fetch(endpoint, {
        method: "POST",
        signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      });

      console.log("[YouTube Copilot][background] Gemini retry response status:", retryResponse.status);
      if (!retryResponse.ok) {
        const retryBody = await retryResponse.text();
        console.error("[YouTube Copilot][background] Gemini retry error body:", retryBody);
        throw new Error(
          `Gemini request failed: ${retryResponse.status} ${formatQuotaHint(retryBody)}`
        );
      }

      const retryData = await retryResponse.json();
      const retryText = retryData?.candidates?.[0]?.content?.parts?.[0]?.text || "";
      if (!retryText) {
        throw new Error("Gemini returned empty response.");
      }
      return retryText;
    }

    throw new Error(`Gemini request failed: ${response.status} ${formatQuotaHint(errorBody)}`);
  }

  const data = await response.json();
  console.log("[YouTube Copilot][background] Gemini response body:", data);
  const text = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
  if (!text) {
    throw new Error("Gemini returned empty response.");
  }
  return text;
}

function parseRetryDelayMs(errorBodyText) {
  try {
    const json = JSON.parse(errorBodyText);
    const details = Array.isArray(json?.error?.details) ? json.error.details : [];
    const retryInfo = details.find((d) => d?.["@type"]?.includes("RetryInfo"));
    const retryDelay = retryInfo?.retryDelay || "";
    const secondsMatch = String(retryDelay).match(/^(\d+)s$/);
    if (secondsMatch) {
      return Number(secondsMatch[1]) * 1000;
    }
  } catch (_e) {
    // ignore
  }
  return 0;
}

function formatQuotaHint(errorBodyText) {
  // Keep user-facing error short and actionable.
  if (errorBodyText.includes("Quota exceeded") || errorBodyText.includes("RESOURCE_EXHAUSTED")) {
    return "Quota exceeded. Enable billing / increase Gemini API quota, then retry.";
  }
  return errorBodyText;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function getSupportedModelName() {
  if (cachedSupportedModelName) {
    return cachedSupportedModelName;
  }

  const listUrl = `https://generativelanguage.googleapis.com/v1/models?key=${CONFIG.API_KEY}`;
  console.log("[YouTube Copilot][background] Listing models URL:", listUrl);

  const response = await fetch(listUrl);
  if (!response.ok) {
    const body = await response.text();
    console.error("[YouTube Copilot][background] ListModels failed body:", body);
    throw new Error(`ListModels failed: ${response.status} ${body}`);
  }

  const data = await response.json();
  const models = Array.isArray(data?.models) ? data.models : [];

  // Find models that support generateContent.
  const supporting = models.filter((m) =>
    Array.isArray(m?.supportedGenerationMethods) &&
    m.supportedGenerationMethods.includes("generateContent")
  );

  // Prefer known fast models if available.
  for (const preferred of CONFIG.PREFERRED_MODELS) {
    const found = supporting.find((m) => m.name === `models/${preferred}`);
    if (found) {
      cachedSupportedModelName = preferred;
      console.log("[YouTube Copilot][background] Selected preferred model:", preferred);
      return cachedSupportedModelName;
    }
  }

  // Otherwise fall back to the first supported model.
  const first = supporting[0]?.name; // e.g. "models/gemini-2.0-flash"
  if (first && typeof first === "string" && first.startsWith("models/")) {
    cachedSupportedModelName = first.replace(/^models\//, "");
    console.log("[YouTube Copilot][background] Selected fallback model:", cachedSupportedModelName);
    return cachedSupportedModelName;
  }

  throw new Error("No models available for generateContent. Check API access/quota.");
}

function parseAnalysis(rawText, context = {}) {
  const cleaned = extractJsonString(rawText);
  const parsed = JSON.parse(cleaned);

  if (!Array.isArray(parsed.summary) || parsed.summary.length !== 5) {
    throw new Error("Invalid AI response: summary");
  }
  if (!Number.isInteger(parsed.score) || parsed.score < 1 || parsed.score > 10) {
    throw new Error("Invalid AI response: score");
  }

  const parsedAudience = typeof parsed.audience === "string" ? parsed.audience.trim() : "";
  const normalizedAudience =
    parsedAudience ||
    String(parsed?.channelIntelligence?.audienceType || "").trim() ||
    "General viewers";

  const viewerInsights = Array.isArray(parsed.viewerInsights)
    ? parsed.viewerInsights.filter((x) => typeof x === "string" && x.trim()).slice(0, 5)
    : [];
  if (viewerInsights.length < 3) {
    throw new Error("Invalid AI response: viewerInsights");
  }

  const ci = parsed.channelIntelligence || {};
  const allowedChannelTypes = [
    "Educational",
    "Entertainment",
    "Podcast / conversation",
    "News / commentary",
    "Influencer / lifestyle"
  ];
  const allowedIntents = ["Learning", "Entertainment", "Debate", "Opinion"];
  const allowedClickbaitRisk = ["Low", "Medium", "High"];

  const deterministicChannelType = inferChannelType(context.channelInfo, context.title);
  if (!allowedChannelTypes.includes(ci.channelType)) {
    ci.channelType = deterministicChannelType;
  }
  const deterministicAudienceType = inferAudienceType({
    title: context.title,
    transcript: context.transcript,
    channelType: deterministicChannelType,
    aiAudienceType: ci.audienceType
  });
  const normalizedIntent = normalizeIntent(ci.intent, deterministicChannelType);
  if (!allowedIntents.includes(normalizedIntent)) {
    throw new Error("Invalid AI response: intent");
  }
  const normalizedClickbaitRisk = normalizeClickbaitRisk(ci.clickbaitRisk);
  if (!allowedClickbaitRisk.includes(normalizedClickbaitRisk)) {
    throw new Error("Invalid AI response: clickbaitRisk");
  }
  if (typeof ci.contentStyle !== "string" || !ci.contentStyle.trim()) {
    throw new Error("Invalid AI response: contentStyle");
  }
  if (typeof ci.context !== "string" || !ci.context.trim()) {
    throw new Error("Invalid AI response: context");
  }

  const cultural = parsed.culturalContext || {};
  if (typeof cultural.industryUse !== "string" || !cultural.industryUse.trim()) {
    throw new Error("Invalid AI response: culturalContext.industryUse");
  }
  if (typeof cultural.culturalRole !== "string" || !cultural.culturalRole.trim()) {
    throw new Error("Invalid AI response: culturalContext.culturalRole");
  }
  if (typeof cultural.impactPattern !== "string" || !cultural.impactPattern.trim()) {
    throw new Error("Invalid AI response: culturalContext.impactPattern");
  }

  const formatPurpose = parsed.formatPurpose || {};
  if (typeof formatPurpose.purpose !== "string" || !formatPurpose.purpose.trim()) {
    throw new Error("Invalid AI response: formatPurpose.purpose");
  }
  if (typeof formatPurpose.audienceBehavior !== "string" || !formatPurpose.audienceBehavior.trim()) {
    throw new Error("Invalid AI response: formatPurpose.audienceBehavior");
  }

  const viewerFit = typeof parsed.viewerFit === "string" ? parsed.viewerFit.trim() : "";
  const verdict = typeof parsed.verdict === "string" ? parsed.verdict.trim() : "";
  if (!viewerFit) {
    throw new Error("Invalid AI response: viewerFit");
  }
  if (!verdict) {
    throw new Error("Invalid AI response: verdict");
  }

  const confidence = parsed.confidence || {};
  const overallConfidence = Number(confidence.overall);
  const allowedConfidence = ["low", "medium", "high"];
  const normalizedOverall = Number.isFinite(overallConfidence)
    ? Math.min(100, Math.max(0, overallConfidence))
    : 65;
  const normalizedTranscriptConfidence = allowedConfidence.includes(
    String(confidence.transcript || "").toLowerCase()
  )
    ? String(confidence.transcript).toLowerCase()
    : "medium";
  const normalizedCommentsConfidence = allowedConfidence.includes(
    String(confidence.comments || "").toLowerCase()
  )
    ? String(confidence.comments).toLowerCase()
    : "medium";
  const normalizedMetadataConfidence = allowedConfidence.includes(
    String(confidence.metadata || "").toLowerCase()
  )
    ? String(confidence.metadata).toLowerCase()
    : "medium";

  const evidence = Array.isArray(parsed.evidence)
    ? parsed.evidence.filter((x) => typeof x === "string" && x.trim()).slice(0, 5)
    : [];
  const normalizedEvidence =
    evidence.length >= 2
      ? evidence
      : [
          "Transcript signals are moderately consistent.",
          "Comment patterns show mixed but useful viewer reactions."
        ];

  const keyMoments = Array.isArray(parsed.keyMoments)
    ? parsed.keyMoments
        .map((m) => ({
          time: String(m?.time || "").trim(),
          reason: String(m?.reason || "").trim()
        }))
        .filter((m) => m.time && m.reason)
        .slice(0, 3)
    : [];
  const normalizedKeyMoments =
    keyMoments.length >= 2 && !looksLikeTemplateMoments(keyMoments)
      ? keyMoments
      : deriveDynamicKeyMomentsFromTranscript(context.transcript);

  return {
    summary: parsed.summary,
    score: parsed.score,
    audience: normalizedAudience,
    viewerInsights,
    channelIntelligence: {
      channelType: deterministicChannelType,
      contentStyle: ci.contentStyle.trim(),
      audienceType: deterministicAudienceType,
      intent: normalizedIntent,
      clickbaitRisk: normalizedClickbaitRisk,
      context: ci.context.trim()
    },
    culturalContext: {
      industryUse: cultural.industryUse.trim(),
      culturalRole: cultural.culturalRole.trim(),
      impactPattern: cultural.impactPattern.trim()
    },
    formatPurpose: {
      purpose: formatPurpose.purpose.trim(),
      audienceBehavior: formatPurpose.audienceBehavior.trim()
    },
    viewerFit,
    verdict,
    confidence: {
      overall: Math.round(normalizedOverall),
      transcript: normalizedTranscriptConfidence,
      comments: normalizedCommentsConfidence,
      metadata: normalizedMetadataConfidence
    },
    evidence: normalizedEvidence,
    keyMoments: normalizedKeyMoments
  };
}

function looksLikeTemplateMoments(moments) {
  const joined = moments
    .map((m) => `${String(m.time || "").trim()} ${String(m.reason || "").toLowerCase()}`)
    .join(" | ");
  return (
    joined.includes("00:45") ||
    joined.includes("02:10") ||
    joined.includes("04:05") ||
    joined.includes("concise takeaway") ||
    joined.includes("most informative")
  );
}

function deriveDynamicKeyMomentsFromTranscript(transcriptText) {
  const text = String(transcriptText || "");
  // Extract lines like: "01:23 - sentence..."
  const matches = Array.from(text.matchAll(/(^|\n)(\d{1,2}:\d{2})\s*-\s*([^\n]+)/g));
  if (!matches.length) {
    return [];
  }

  const candidates = matches
    .map((m) => ({
      time: normalizeTimestamp(m[2]),
      reason: String(m[3] || "").replace(/\s+/g, " ").trim()
    }))
    .filter((x) => x.time && x.reason);

  if (!candidates.length) {
    return [];
  }

  const first = candidates[0];
  const mid = candidates[Math.floor(candidates.length / 2)];
  const last = candidates[Math.max(candidates.length - 1, 0)];

  return [
    { time: first.time, reason: shortReason(first.reason, "Topic setup starts here.") },
    { time: mid.time, reason: shortReason(mid.reason, "Most useful section for context.") },
    { time: last.time, reason: shortReason(last.reason, "Wrap-up or key takeaway appears here.") }
  ];
}

function normalizeTimestamp(raw) {
  const parts = String(raw || "").trim().split(":").map((p) => Number(p));
  if (parts.some((n) => Number.isNaN(n))) return "";
  if (parts.length === 2) {
    return `${String(parts[0]).padStart(2, "0")}:${String(parts[1]).padStart(2, "0")}`;
  }
  if (parts.length === 3) {
    const total = parts[0] * 3600 + parts[1] * 60 + parts[2];
    const mm = String(Math.floor(total / 60)).padStart(2, "0");
    const ss = String(total % 60).padStart(2, "0");
    return `${mm}:${ss}`;
  }
  return "";
}

function shortReason(reason, fallback) {
  const text = String(reason || "").trim();
  if (!text) return fallback;
  return text.length > 90 ? `${text.slice(0, 89)}…` : text;
}

function inferChannelType(channelInfo, title) {
  const name = String(channelInfo?.name || "").toLowerCase();
  const description = String(channelInfo?.description || "").toLowerCase();
  const text = `${name} ${description} ${String(title || "").toLowerCase()}`;

  if (/(mit|stanford|harvard|university|academy|course|lecture|tutorial|lesson)/.test(text)) {
    return "Educational";
  }
  if (/(podcast|conversation|interview|talk show|episode)/.test(text)) {
    return "Podcast / conversation";
  }
  if (/(news|journal|commentary|breaking news|politics|debate panel)/.test(text)) {
    return "News / commentary";
  }
  if (/(vlog|lifestyle|daily life|beauty|travel|fashion|influencer)/.test(text)) {
    return "Influencer / lifestyle";
  }
  return "Entertainment";
}

function inferAudienceType({ title, transcript, channelType, aiAudienceType }) {
  const titleText = String(title || "").toLowerCase();
  const transcriptText = String(transcript || "").toLowerCase();
  const combined = `${titleText} ${transcriptText}`;
  const aiCandidate = String(aiAudienceType || "").trim();

  if (channelType === "Educational") {
    if (/(ai|machine learning|ml|llm|neural|model|prompt)/.test(combined)) return "AI/ML enthusiasts";
    if (/(code|coding|javascript|python|react|node|debug|api|developer)/.test(combined)) return "Developers";
    if (/(student|exam|assignment|class|college|university)/.test(combined)) return "Students";
    return "Tech learners";
  }

  if (channelType === "Podcast / conversation") {
    if (/(philosophy|ethics|ideology|debate|argument)/.test(combined)) return "Philosophy / debate listeners";
    if (/(learn|insight|explain|analysis|deep dive)/.test(combined)) return "Knowledge seekers";
    return "Long-form discussion audience";
  }

  if (channelType === "News / commentary") {
    if (/(market|finance|industry|business|policy|regulation)/.test(combined)) {
      return "Industry professionals";
    }
    if (/(update|news|today|current|latest|breaking)/.test(combined)) {
      return "Current affairs audience";
    }
    return "Information seekers";
  }

  if (/(music|song|lyrics|official video|remix|album|beat|track|rapper|hip hop|punjabi|edm|pop)/.test(combined)) {
    if (/(punjabi|bhangra|sidhu|diljit)/.test(combined)) return "Punjabi music fans";
    if (/(hip hop|rap|rapper|drill|trap)/.test(combined)) return "Hip-hop listeners";
    if (/(edm|house|techno|dj|festival mix)/.test(combined)) return "EDM lovers";
    if (/(pop|chartbuster|mainstream)/.test(combined)) return "Pop music audience";
    return "Casual listeners";
  }

  if (/(comedy|funny|meme|roast|prank|skit|viral|lol)/.test(combined)) {
    if (/(meme|shitpost|template)/.test(combined)) return "Meme audience";
    if (/(viral|trend|shorts)/.test(combined)) return "Viral content consumers";
    return "Casual entertainment viewers";
  }

  if (aiCandidate && !/^(beginner|intermediate|advanced)$/i.test(aiCandidate)) {
    return aiCandidate;
  }
  return "Casual entertainment viewers";
}

function normalizeIntent(value, channelType) {
  const raw = String(value || "").trim().toLowerCase();

  if (/(learn|education|tutorial|guide|explain|study|teaching|informative)/.test(raw)) {
    return "Learning";
  }
  if (/(entertain|fun|music|comedy|viral|clip|reaction|lifestyle)/.test(raw)) {
    return "Entertainment";
  }
  if (/(debate|discussion|panel|argument|counterpoint)/.test(raw)) {
    return "Debate";
  }
  if (/(opinion|commentary|take|editorial|viewpoint|analysis)/.test(raw)) {
    return "Opinion";
  }

  // Fallback by deterministic channel type to avoid throwing.
  if (channelType === "Educational") return "Learning";
  if (channelType === "Podcast / conversation") return "Debate";
  if (channelType === "News / commentary") return "Opinion";
  return "Entertainment";
}

function normalizeClickbaitRisk(value) {
  const raw = String(value || "").trim().toLowerCase();
  if (raw === "low" || /low|minimal|unlikely/.test(raw)) return "Low";
  if (raw === "high" || /high|severe|very likely/.test(raw)) return "High";
  if (raw === "medium" || /medium|moderate|mixed/.test(raw)) return "Medium";
  return "Medium";
}

function extractJsonString(text) {
  const cleaned = String(text).replace(/```json|```/g, "").trim();
  const first = cleaned.indexOf("{");
  const last = cleaned.lastIndexOf("}");
  if (first === -1 || last === -1 || last <= first) {
    throw new Error("AI response did not include JSON.");
  }
  return cleaned.slice(first, last + 1);
}
