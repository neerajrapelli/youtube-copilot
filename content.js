// Content scripts run directly inside matching web pages.
// This script runs on YouTube pages and checks if the current page is a video.

/**
 * Checks whether a URL represents a YouTube video page.
 * Beginner note:
 * "watch?v=" is the common pattern in YouTube video links.
 */
function isYouTubeVideoPage(url) {
  return typeof url === "string" && url.includes("youtube.com/watch?v=");
}

// -----------------------------
// AI analysis state (API calls are in background.js)
// -----------------------------
const transcriptCacheByUrl = new Map();
const analysisCacheByUrl = new Map();
const inFlightAnalysisByUrl = new Map();
const transcriptSegmentsByUrl = new Map();
let runId = 0;
let syncIntervalId = 0;
let titleSyncIntervalId = 0;
let activeVideoId = null;
let activeVideoUrl = window.location.href;
let currentAbortController = null;
let uiReady = false;
let aiProcessing = false;
let videoData = {
  title: "",
  url: "",
  channelInfo: null,
  transcript: [], // [{ time: seconds, text: string }]
  transcriptText: "",
  viewerInsights: [],
  transcriptSegments: [],
  currentSegmentIndex: -1,
  aiAnalysis: null,
  aiVideoUrl: "",
  uiReady: false,
  aiProcessing: false,
  status: "idle",
  error: "",
  infoMessage: ""
};

console.log("[YouTube Copilot] Content script loaded.");

// Fast bootstrap: set title state immediately for instant popup feedback.
bootstrapQuickVideoTitleState();

/**
 * Small helper that logs what page type we are on.
 * For a real product, this is where video analysis logic can be added later.
 */
async function detectPageType() {
  if (!currentAbortController) {
    currentAbortController = new AbortController();
  }
  const myRunId = ++runId;
  const currentUrl = window.location.href;
  const currentVideoId = getVideoId();
  const signal = currentAbortController?.signal;

  if (!isYouTubeVideoPage(currentUrl)) {
    activeVideoId = null;
    activeVideoUrl = currentUrl;
    uiReady = false;
    aiProcessing = false;
    console.log("[YouTube Copilot] Not a video page:", currentUrl);
    updateVideoData({
      title: "",
      url: currentUrl,
      channelInfo: null,
      transcript: [],
      transcriptText: "",
      transcriptSegments: [],
      currentSegmentIndex: -1,
      aiAnalysis: null,
      aiVideoUrl: "",
      status: "error",
      error: "Not a YouTube video page.",
      infoMessage: ""
    });
    return;
  }

  // Flow A: instant UI update (independent from AI pipeline).
  activeVideoId = currentVideoId;
  activeVideoUrl = currentUrl;
  if (signal?.aborted) {
    return;
  }
  const videoTitle = getVideoTitle();
  const channelInfo = extractChannelMetadata();
  if (currentVideoId !== activeVideoId || signal?.aborted) {
    return;
  }
  updateVideoData({
    title: videoTitle,
    url: currentUrl,
    channelInfo,
    transcript: [],
    transcriptText: "",
    transcriptSegments: [],
    currentSegmentIndex: -1,
    aiAnalysis: null,
    aiVideoUrl: "",
    status: "transcript_loading",
    error: "",
    infoMessage: "Analyzing new video..."
  });
  uiReady = false;
  aiProcessing = false;

  safeRuntimeSendMessage({
    type: "YOUTUBE_COPILOT_VIDEO_INFO",
    title: videoTitle,
    url: currentUrl
  });

  const transcriptText = await extractTranscriptTextWithRetry(currentUrl, signal);
  if (myRunId !== runId || currentVideoId !== activeVideoId || signal?.aborted) {
    return;
  }

  if (transcriptText) {
    const structuredSegments = normalizeTranscriptSegments(getCachedTranscriptSegments(currentUrl));
    updateVideoData({
      transcript: structuredSegments,
      transcriptText: transcriptText,
      transcriptSegments: getCachedTranscriptSegments(currentUrl),
      status: "ui_ready",
      error: "",
      infoMessage: "Analyzing new video..."
    });
    setupVideoTimeSync(currentUrl);
  } else {
    updateVideoData({
      transcript: [],
      transcriptText: "",
      transcriptSegments: [],
      status: "ui_ready",
      error: "",
      infoMessage: "Transcript not available - using video metadata analysis"
    });
  }
  uiReady = true;

  // Flow B: async AI pipeline (never blocks UI flow).
  runAiAnalysisFlow({
    myRunId,
    videoId: currentVideoId,
    url: currentUrl,
    title: videoTitle,
    channelInfo,
    transcriptText,
    signal
  });
}

async function runAiAnalysisFlow({ myRunId, videoId, url, title, channelInfo, transcriptText, signal }) {
  if (signal?.aborted || videoId !== activeVideoId) {
    return;
  }
  aiProcessing = true;
  updateVideoData({});

  const aiInput = transcriptText
    ? buildAiInput({ title, transcriptText, url })
    : buildMetadataFallbackInput(title);

  try {
    const aiResponse = await requestAnalysisFromBackground(url, title, aiInput, channelInfo, signal);
    if (myRunId !== runId || videoId !== activeVideoId || signal?.aborted) {
      return;
    }
    if (!aiResponse || aiResponse.videoUrl !== activeVideoUrl || videoId !== activeVideoId) {
      return;
    }

    const aiResult = aiResponse.analysis;
    aiProcessing = false;
    updateVideoData({
      aiAnalysis: {
        score: aiResult.score,
        summary: aiResult.summary,
        audience: aiResult.audience,
        viewerInsights: Array.isArray(aiResult.viewerInsights) ? aiResult.viewerInsights : [],
        channelIntelligence: aiResult.channelIntelligence || null,
        culturalContext: aiResult.culturalContext || null,
        formatPurpose: aiResult.formatPurpose || null,
        viewerFit: aiResult.viewerFit || "",
        verdict: aiResult.verdict || "",
        confidence: aiResult.confidence || null,
        evidence: Array.isArray(aiResult.evidence) ? aiResult.evidence : [],
        keyMoments: Array.isArray(aiResult.keyMoments) ? aiResult.keyMoments : []
      },
      aiVideoUrl: url,
      status: "ready",
      error: "",
      infoMessage: transcriptText ? "" : "Transcript not available - using video metadata analysis"
    });
    notifyAnalysisReady(url, aiResult);
  } catch (error) {
    if (signal?.aborted || String(error?.message || "").includes("aborted")) {
      return;
    }
    aiProcessing = false;
    updateVideoData({
      status: "error",
      error: error?.message || "Could not analyze this video."
    });
  } finally {
    if (videoId === activeVideoId) {
      aiProcessing = false;
    }
  }
}

function getVideoId() {
  try {
    return new URL(window.location.href).searchParams.get("v");
  } catch (_error) {
    return null;
  }
}

function resetExtensionUI() {
  uiReady = false;
  aiProcessing = false;
  updateVideoData({
    title: "",
    url: window.location.href,
    channelInfo: null,
    transcript: [],
    transcriptText: "",
    transcriptSegments: [],
    currentSegmentIndex: -1,
    aiAnalysis: null,
    aiVideoUrl: "",
    status: "loading",
    error: "",
    infoMessage: "Analyzing new video..."
  });
}

function abortOngoingRequests() {
  runId += 1; // invalidate in-flight detectPageType async work
  if (currentAbortController) {
    currentAbortController.abort();
  }
  currentAbortController = new AbortController();
  safeRuntimeSendMessage({ type: "YOUTUBE_COPILOT_ABORT_ACTIVE_ANALYSIS" });
}

function clearTranscript() {
  const oldUrl = videoData.url;
  if (oldUrl) {
    transcriptCacheByUrl.delete(oldUrl);
    transcriptSegmentsByUrl.delete(oldUrl);
    analysisCacheByUrl.delete(oldUrl);
    inFlightAnalysisByUrl.delete(oldUrl);
  }
}

function showLoadingState() {
  uiReady = false;
  aiProcessing = true;
  updateVideoData({
    status: "loading",
    error: "",
    infoMessage: "Analyzing new video..."
  });
}

function startAnalysis(videoId) {
  if (!videoId) {
    return;
  }
  detectPageType();
}

function handleVideoChange(videoId) {
  activeVideoId = videoId;
  activeVideoUrl = window.location.href;

  // STEP 1: Cancel any ongoing request and create fresh abort controller.
  abortOngoingRequests();

  // STEP 2: Clear old UI immediately
  resetExtensionUI();

  // STEP 3: Clear transcript cache for old video.
  clearTranscript();

  // STEP 4: Keep instant loading UX for the new video.
  showLoadingState();
  scheduleFastTitleRefresh(videoId);

  // STEP 5: Start new analysis pipeline.
  startAnalysis(videoId);
}

function scheduleFastTitleRefresh(videoId) {
  if (titleSyncIntervalId) {
    window.clearInterval(titleSyncIntervalId);
    titleSyncIntervalId = 0;
  }

  const startedAt = Date.now();
  const maxDurationMs = 2000;
  const intervalMs = 150;

  const refreshTick = () => {
    if (videoId !== activeVideoId) {
      window.clearInterval(titleSyncIntervalId);
      titleSyncIntervalId = 0;
      return;
    }

    const title = getVideoTitle();
    if (title) {
      updateVideoData({ title, url: window.location.href });
    }

    if (Date.now() - startedAt >= maxDurationMs) {
      window.clearInterval(titleSyncIntervalId);
      titleSyncIntervalId = 0;
    }
  };

  refreshTick();
  titleSyncIntervalId = window.setInterval(refreshTick, intervalMs);
}

function checkVideoChange() {
  const newVideoId = getVideoId();
  if (newVideoId && newVideoId !== activeVideoId) {
    handleVideoChange(newVideoId);
  }
}

function buildMetadataFallbackInput(title) {
  const description = extractVideoDescription();
  const commentsContext = buildAudienceCommentContext();
  const channelContext = buildChannelContextLine();

  return [
    `Video title: ${title}`,
    channelContext,
    description ? `Video description: ${description}` : "Video description: not available",
    commentsContext || "Viewer comments: not available"
  ].join("\n");
}

function buildAiInput({ title, transcriptText, url }) {
  const channelContext = buildChannelContextLine();
  const commentsContext = buildAudienceCommentContext();
  const momentsContext = buildTimestampedTranscriptContext(url);
  return [
    channelContext,
    commentsContext || "Viewer comments: not available",
    momentsContext || "Timestamped segments: not available",
    "Transcript:",
    transcriptText,
    `Video title: ${title}`
  ].join("\n\n");
}

function buildTimestampedTranscriptContext(url) {
  const segments = getCachedTranscriptSegments(url);
  if (!Array.isArray(segments) || !segments.length) {
    return "";
  }
  const limited = segments.slice(0, 80);
  const lines = limited.map((segment) => {
    const sec = Number(segment?.startSec ?? timestampToSeconds(segment?.time));
    const text = String(segment?.text || "").replace(/\s+/g, " ").trim();
    if (!text) {
      return "";
    }
    return `${secondsToTimestamp(sec)} - ${text}`;
  }).filter(Boolean);
  return lines.length ? `Timestamped segments:\n${lines.join("\n")}` : "";
}

function buildChannelContextLine() {
  const info = extractChannelMetadata();
  return [
    `Channel name: ${info.name || "Unknown channel"}`,
    `Channel description: ${info.description || "not available"}`,
    `Channel category hint: ${info.category}`
  ].join("\n");
}

function extractChannelMetadata() {
  const nameSelectors = [
    "ytd-watch-metadata #channel-name a",
    "#owner #channel-name a",
    "ytd-video-owner-renderer #channel-name a"
  ];
  const descriptionSelectors = [
    "ytd-video-owner-renderer #description",
    "ytd-video-owner-renderer #owner-description",
    "#owner #text-container"
  ];

  let name = "";
  for (const selector of nameSelectors) {
    const text = document.querySelector(selector)?.textContent?.trim();
    if (text) {
      name = text;
      break;
    }
  }

  let description = "";
  for (const selector of descriptionSelectors) {
    const text = document.querySelector(selector)?.textContent?.trim();
    if (text) {
      description = text.replace(/\s+/g, " ").slice(0, 500);
      break;
    }
  }

  return {
    name,
    description,
    category: classifyChannelType(name, description)
  };
}

function classifyChannelType(name, description) {
  const blob = `${name || ""} ${description || ""}`.toLowerCase();
  if (/(mit|stanford|harvard|university|academy|course|lecture|tutorial)/.test(blob)) {
    return "Educational";
  }
  if (/(podcast|conversation|interview|talk show|long form chat)/.test(blob)) {
    return "Podcast / conversation";
  }
  if (/(news|journal|politic|commentary|breaking|analysis)/.test(blob)) {
    return "News / commentary";
  }
  if (/(vlog|lifestyle|daily|influencer|beauty|travel|fashion)/.test(blob)) {
    return "Influencer / lifestyle";
  }
  return "Entertainment";
}

function extractVideoDescription() {
  const selectors = [
    "ytd-watch-metadata #description-inline-expander",
    "ytd-text-inline-expander#description-inline-expander",
    "#description yt-formatted-string"
  ];
  for (const selector of selectors) {
    const el = document.querySelector(selector);
    const text = el?.textContent?.trim();
    if (text) {
      return text.slice(0, 2000);
    }
  }
  return "";
}

function extractCommentSnippet() {
  const commentEl =
    document.querySelector("ytd-comment-thread-renderer #content-text") ||
    document.querySelector("#content-text.ytd-comment-renderer");
  const text = commentEl?.textContent?.trim() || "";
  return text.slice(0, 500);
}

function getTopComments(limit = 20) {
  const nodes = Array.from(document.querySelectorAll("ytd-comment-thread-renderer #content-text"));
  const comments = [];
  const seen = new Set();

  for (const node of nodes) {
    const text = (node?.textContent || "").trim().replace(/\s+/g, " ");
    if (!text || seen.has(text)) {
      continue;
    }
    seen.add(text);
    comments.push(text);
    if (comments.length >= limit) {
      break;
    }
  }

  return comments;
}

function buildAudienceCommentContext() {
  const comments = getTopComments(20);
  if (!comments.length) {
    return "";
  }
  return `Viewer comments (${comments.length}):\n${comments.map((c, i) => `${i + 1}. ${c}`).join("\n")}`;
}

function updateVideoData(partial) {
  videoData = {
    ...videoData,
    ...partial,
    uiReady,
    aiProcessing
  };
  console.log("[YouTube Copilot] state updated", videoData);
}

function bootstrapQuickVideoTitleState() {
  const currentUrl = window.location.href;
  if (!isYouTubeVideoPage(currentUrl)) {
    return;
  }

  const title = getVideoTitle();
  updateVideoData({
    title,
    url: currentUrl,
    status: "loading",
    error: "",
    infoMessage: "Analyzing new video..."
  });
}

/**
 * Reads the video title from the page.
 * We try page elements first, then fallback to document.title.
 */
function getVideoTitle() {
  // YouTube can render the title in different elements.
  const selectors = [
    "ytd-watch-metadata h1 yt-formatted-string",
    "h1.ytd-watch-metadata yt-formatted-string",
    "h1.title yt-formatted-string",
    "h1.ytd-video-primary-info-renderer"
  ];

  let headingText = "";
  for (const selector of selectors) {
    const headingElement = document.querySelector(selector);
    const text = headingElement?.textContent?.trim();
    if (text) {
      headingText = text;
      break;
    }
  }

  if (headingText) {
    return headingText;
  }

  // Fallback: browser tab title usually looks like "Video Name - YouTube".
  const tabTitle = document.title.replace(/\s*-\s*YouTube\s*$/i, "").trim();
  return tabTitle || "Unknown title";
}

/**
 * Waits for an element to appear for a short time.
 * Beginner note:
 * Many YouTube elements load after the page first appears,
 * so we sometimes need to wait before querying them.
 */
function waitForElement(selector, timeoutMs = 5000) {
  return new Promise((resolve) => {
    const startTime = Date.now();

    const check = () => {
      const element = document.querySelector(selector);
      if (element) {
        resolve(element);
        return;
      }

      if (Date.now() - startTime >= timeoutMs) {
        resolve(null);
        return;
      }

      window.setTimeout(check, 200);
    };

    check();
  });
}

/**
 * Automatically fetch transcript with retries (up to 10 seconds).
 * Order:
 * 1) In-memory cache
 * 2) YouTube caption track API
 * 3) DOM transcript segments (if already on page)
 */
async function extractTranscriptTextWithRetry(url, signal) {
  const cached = getCachedTranscript(url);
  if (cached) {
    return cached;
  }

  const retryEveryMs = 2500; // 2.5 seconds
  const maxDurationMs = 10000; // 10 seconds
  const startedAt = Date.now();

  while (Date.now() - startedAt <= maxDurationMs) {
    if (signal?.aborted) {
      return "";
    }
    console.log("[YouTube Copilot] attempting transcript fetch");

    const fromApi = await fetchTranscriptFromCaptionsApi(signal);
    if (fromApi?.text) {
      setCachedTranscript(url, fromApi.text);
      setCachedTranscriptSegments(url, fromApi.segments || []);
      notifyTranscriptReady(url, fromApi.text);
      console.log("[YouTube Copilot] transcript found");
      return fromApi.text;
    }

    const fromDomSegments = collectStructuredTranscriptFromPanel();
    if (fromDomSegments.length) {
      const fromDomText = transcriptSegmentsToText(fromDomSegments);
      setCachedTranscript(url, fromDomText);
      setCachedTranscriptSegments(url, fromDomSegments);
      notifyTranscriptReady(url, fromDomText);
      console.log("[YouTube Copilot] transcript found");
      return fromDomText;
    }

    // Last fallback: open transcript panel silently, extract, and restore UI.
    const fromSilentUi = await extractTranscriptViaInvisiblePanelFlow();
    if (fromSilentUi?.text) {
      setCachedTranscript(url, fromSilentUi.text);
      setCachedTranscriptSegments(url, fromSilentUi.segments || []);
      notifyTranscriptReady(url, fromSilentUi.text);
      console.log("[YouTube Copilot] transcript found");
      return fromSilentUi.text;
    }

    if (Date.now() - startedAt + retryEveryMs <= maxDurationMs) {
      console.log("[YouTube Copilot] retrying transcript fetch");
      await delay(retryEveryMs, signal);
    } else {
      break;
    }
  }

  return "";
}

function delay(ms, signal) {
  return new Promise((resolve) => {
    const timeout = window.setTimeout(resolve, ms);
    if (signal) {
      signal.addEventListener(
        "abort",
        () => {
          window.clearTimeout(timeout);
          resolve();
        },
        { once: true }
      );
    }
  });
}

/**
 * Tries to get transcript directly from YouTube caption track URLs.
 */
async function fetchTranscriptFromCaptionsApi(signal) {
  try {
    const tracks = getCaptionTracksFromPlayerResponse();
    if (!tracks.length) {
      return "";
    }

    // Pick first available caption track.
    const captionUrl = tracks[0].baseUrl;
    if (!captionUrl) {
      return "";
    }

    const url = captionUrl.includes("fmt=") ? captionUrl : `${captionUrl}&fmt=json3`;
    const response = await fetch(url, { signal });
    if (!response.ok) {
      return "";
    }

    const data = await response.json();
    const parsed = parseJson3Transcript(data);
    return parsed;
  } catch (error) {
    console.log("[YouTube Copilot] Transcript API fetch note:", error);
    return "";
  }
}

function getCaptionTracksFromPlayerResponse() {
  const candidates = [];

  if (window.ytInitialPlayerResponse) {
    candidates.push(window.ytInitialPlayerResponse);
  }

  if (window.ytplayer?.config?.args?.player_response) {
    try {
      candidates.push(JSON.parse(window.ytplayer.config.args.player_response));
    } catch (_error) {
      // Ignore parse failures and continue.
    }
  }

  for (const playerResponse of candidates) {
    const tracks =
      playerResponse?.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
    if (tracks.length) {
      return tracks;
    }
  }

  return [];
}

function parseJson3Transcript(jsonData) {
  const events = Array.isArray(jsonData?.events) ? jsonData.events : [];
  const lines = [];
  const segments = [];

  for (const event of events) {
    const segs = Array.isArray(event?.segs) ? event.segs : [];
    const line = segs
      .map((segment) => (typeof segment?.utf8 === "string" ? segment.utf8 : ""))
      .join("")
      .trim();

    if (line) {
      lines.push(line);
      const startSec = Number(event?.tStartMs || 0) / 1000;
      const durationSec = Number(event?.dDurationMs || 0) / 1000;
      segments.push({
        time: secondsToTimestamp(startSec),
        text: line,
        startSec,
        endSec: startSec + (durationSec || 2)
      });
    }
  }

  return {
    text: lines.join(" ").replace(/\s+/g, " ").trim(),
    segments
  };
}

function notifyTranscriptReady(url, transcript) {
  safeRuntimeSendMessage({
    type: "YOUTUBE_COPILOT_TRANSCRIPT_READY",
    url,
    transcript
  });
}

function notifyAnalysisReady(url, aiResult) {
  safeRuntimeSendMessage({
    type: "YOUTUBE_COPILOT_ANALYSIS_READY",
    url,
    aiResult
  });
}

function safeRuntimeSendMessage(payload) {
  try {
    chrome.runtime.sendMessage(payload, () => {
      if (chrome.runtime.lastError) {
        // Best effort only: popup/background may be reloading or unavailable.
        console.log("[YouTube Copilot] runtime message note:", chrome.runtime.lastError.message);
      }
    });
  } catch (error) {
    const message = String(error?.message || error);
    if (message.includes("Extension context invalidated")) {
      // Ignore teardown race during navigation/reload.
      return;
    }
    throw error;
  }
}

/**
 * Reads transcript rows as structured segments: { time, text }.
 */
function collectStructuredTranscriptFromPanel() {
  const rows = Array.from(document.querySelectorAll("ytd-transcript-segment-renderer"));
  const segments = [];

  for (const row of rows) {
    const timestampEl =
      row.querySelector(".segment-timestamp") ||
      row.querySelector("yt-formatted-string.segment-timestamp");
    const textEl =
      row.querySelector(".segment-text") ||
      row.querySelector("yt-formatted-string.segment-text") ||
      row.querySelector("yt-formatted-string");

    const time = timestampEl?.textContent?.trim() || "";
    const text = textEl?.textContent?.trim() || "";

    if (time && text) {
      const startSec = timestampToSeconds(time);
      segments.push({
        time: secondsToTimestamp(startSec),
        text,
        startSec,
        endSec: startSec + 3
      });
    }
  }

  return segments;
}

async function extractTranscriptViaInvisiblePanelFlow() {
  const showTranscriptButton = document.querySelector('button[aria-label*="Show transcript"]');
  const panelAlreadyOpen = Boolean(
    document.querySelector('ytd-transcript-segment-renderer .segment-text')
  );

  if (!showTranscriptButton && !panelAlreadyOpen) {
    return "";
  }

  const originalX = window.scrollX;
  const originalY = window.scrollY;
  let openedByExtension = false;
  let panelElement = null;
  let previousOpacity = "";
  let previousPointerEvents = "";

  try {
    if (!panelAlreadyOpen && showTranscriptButton) {
      showTranscriptButton.click();
      openedByExtension = true;

      // Prevent visible jump if YouTube scrolls when transcript opens.
      window.scrollTo(originalX, originalY);
    }

    const segmentsReady = await waitForTranscriptSegmentsByObserver(5000);
    if (!segmentsReady) {
      return "";
    }

    // Hide panel while reading to reduce visible flicker.
    panelElement = document.querySelector(
      'ytd-engagement-panel-section-list-renderer[target-id="engagement-panel-searchable-transcript"]'
    );
    if (panelElement) {
      previousOpacity = panelElement.style.opacity;
      previousPointerEvents = panelElement.style.pointerEvents;
      panelElement.style.opacity = "0";
      panelElement.style.pointerEvents = "none";
    }

    const segments = collectStructuredTranscriptFromPanel();
    return {
      text: transcriptSegmentsToText(segments),
      segments
    };
  } finally {
    // Always restore scroll position to original state.
    window.scrollTo(originalX, originalY);

    // Restore panel styles.
    if (panelElement) {
      panelElement.style.opacity = previousOpacity;
      panelElement.style.pointerEvents = previousPointerEvents;
    }

    // If we opened transcript for extraction, close it after reading.
    if (openedByExtension) {
      const hideButton =
        document.querySelector('button[aria-label*="Hide transcript"]') ||
        document.querySelector('button[aria-label*="Close transcript"]') ||
        showTranscriptButton;
      if (hideButton) {
        hideButton.click();
      }
      window.scrollTo(originalX, originalY);
    }
  }
}

function waitForTranscriptSegmentsByObserver(timeoutMs = 5000) {
  return new Promise((resolve) => {
    if (document.querySelector('ytd-transcript-segment-renderer .segment-text')) {
      resolve(true);
      return;
    }

    const observer = new MutationObserver(() => {
      if (document.querySelector('ytd-transcript-segment-renderer .segment-text')) {
        observer.disconnect();
        resolve(true);
      }
    });

    observer.observe(document.body, { childList: true, subtree: true });

    window.setTimeout(() => {
      observer.disconnect();
      resolve(Boolean(document.querySelector('ytd-transcript-segment-renderer .segment-text')));
    }, timeoutMs);
  });
}

function getCachedTranscript(url) {
  return transcriptCacheByUrl.get(url) || "";
}

function setCachedTranscript(url, transcript) {
  transcriptCacheByUrl.set(url, transcript || "");
}

function getCachedTranscriptSegments(url) {
  return transcriptSegmentsByUrl.get(url) || [];
}

function setCachedTranscriptSegments(url, segments) {
  transcriptSegmentsByUrl.set(url, Array.isArray(segments) ? segments : []);
}

function transcriptSegmentsToText(segments) {
  if (!Array.isArray(segments) || !segments.length) {
    return "";
  }
  return segments
    .map((segment) => (typeof segment?.text === "string" ? segment.text.trim() : ""))
    .filter(Boolean)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeTranscriptSegments(segments) {
  if (!Array.isArray(segments)) {
    return [];
  }
  return segments
    .map((segment) => ({
      time: Number(segment?.startSec ?? timestampToSeconds(segment?.time)),
      text: String(segment?.text || "")
    }))
    .filter((segment) => Number.isFinite(segment.time) && segment.time >= 0 && segment.text);
}

function secondsToTimestamp(totalSeconds) {
  const sec = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const mm = String(Math.floor(sec / 60)).padStart(2, "0");
  const ss = String(sec % 60).padStart(2, "0");
  return `${mm}:${ss}`;
}

function timestampToSeconds(value) {
  if (typeof value !== "string" || !value.trim()) {
    return 0;
  }
  const parts = value.trim().split(":").map((p) => Number(p));
  if (parts.some((n) => Number.isNaN(n))) {
    return 0;
  }
  if (parts.length === 2) {
    return parts[0] * 60 + parts[1];
  }
  if (parts.length === 3) {
    return parts[0] * 3600 + parts[1] * 60 + parts[2];
  }
  return 0;
}

function setupVideoTimeSync(url) {
  const video = document.querySelector("video");
  if (!video) {
    return;
  }

  if (syncIntervalId) {
    window.clearInterval(syncIntervalId);
    syncIntervalId = 0;
  }

  const syncTick = () => {
    const segments = getCachedTranscriptSegments(url);
    if (!segments.length) {
      return;
    }

    const currentTime = video.currentTime || 0;
    const index = segments.findIndex(
      (segment) => currentTime >= segment.startSec && currentTime <= segment.endSec
    );

    if (index !== -1 && index !== videoData.currentSegmentIndex) {
      updateVideoData({ currentSegmentIndex: index });
    }
  };

  // YouTube-style sync engine every 500ms.
  syncIntervalId = window.setInterval(syncTick, 500);
  syncTick();
}

function getCachedAnalysis(url) {
  return analysisCacheByUrl.get(url) || null;
}

async function requestAnalysisFromBackground(url, title, transcript, channelInfo, signal) {
  if (signal?.aborted) {
    throw new Error("Request aborted");
  }
  if (analysisCacheByUrl.has(url)) {
    return {
      videoUrl: url,
      analysis: analysisCacheByUrl.get(url)
    };
  }

  if (inFlightAnalysisByUrl.has(url)) {
    return inFlightAnalysisByUrl.get(url);
  }

  const promise = (async () => {
    try {
      const response = await chrome.runtime.sendMessage({
        type: "YOUTUBE_COPILOT_ANALYZE_TRANSCRIPT",
        payload: { url, videoUrl: url, title, transcript, channelInfo }
      });
      if (signal?.aborted) {
        throw new Error("Request aborted");
      }

      if (!response?.ok) {
        throw new Error(response?.error || "Could not analyze transcript.");
      }

      const responseVideoUrl = response?.data?.videoUrl || url;
      const analysis = response?.data?.analysis || response?.data;
      analysisCacheByUrl.set(responseVideoUrl, analysis);
      return {
        videoUrl: responseVideoUrl,
        analysis
      };
    } catch (error) {
      // YouTube is a SPA; when navigating, content script context can be torn down.
      // This prevents noisy uncaught errors during navigation/reloads.
      if (String(error?.message || error).includes("Extension context invalidated")) {
        throw new Error("Page navigated. Please reopen the popup.");
      }
      throw error;
    } finally {
      inFlightAnalysisByUrl.delete(url);
    }
  })();

  inFlightAnalysisByUrl.set(url, promise);
  return promise;
}

// Main message bridge for popup <-> content script communication.
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  console.log("[YouTube Copilot] Message received in content.js:", message?.type);

  if (message?.type === "GET_YOUTUBE_COPILOT_VIDEO_DATA") {
    sendResponse({ ok: true, data: videoData });
    return true;
  }

  if (message?.type === "SET_YOUTUBE_COPILOT_VIDEO_TIME") {
    const seconds = Number(message?.seconds);
    const video = document.querySelector("video");
    if (!video || !Number.isFinite(seconds) || seconds < 0) {
      sendResponse({ ok: false, error: "Could not seek video." });
      return true;
    }

    video.currentTime = seconds;
    video.play().catch(() => {});
    sendResponse({ ok: true });
    return true;
  }

  if (message?.type === "GET_YOUTUBE_COPILOT_VIDEO_INFO") {
    const url = window.location.href;
    const isVideoPage = isYouTubeVideoPage(url);
    if (!isVideoPage) {
      sendResponse({
        ok: true,
        data: { isVideoPage: false, title: "", url, transcript: "", transcriptStatus: "not_video_page" }
      });
      return true;
    }

    const title = getVideoTitle();
    extractTranscriptTextWithRetry(url, currentAbortController?.signal)
      .then((transcript) => {
        setCachedTranscript(url, transcript || "");
        console.log("[YouTube Copilot] Sending video info + transcript to popup.");
        sendResponse({
          ok: true,
          data: {
            isVideoPage: true,
            title,
            url,
            transcript: transcript || "",
            transcriptStatus: transcript ? "ready" : "unavailable"
          }
        });
      })
      .catch((error) => {
        console.error("[YouTube Copilot] Failed to attach transcript to video info:", error);
        sendResponse({
          ok: true,
          data: {
            isVideoPage: true,
            title,
            url,
            transcript: "",
            transcriptStatus: "error"
          }
        });
      });

    // Important: async sendResponse requires keeping channel open.
    return true;
  }

  if (message?.type === "GET_YOUTUBE_COPILOT_TRANSCRIPT") {
    const url = window.location.href;
    if (!isYouTubeVideoPage(url)) {
      sendResponse({
        ok: true,
        data: { isVideoPage: false, transcript: "", status: "not_video_page" }
      });
      return true;
    }

    extractTranscriptTextWithRetry(url, currentAbortController?.signal)
      .then((transcript) => {
        sendResponse({
          ok: true,
          data: {
            isVideoPage: true,
            transcript: transcript || "",
            status: transcript ? "ready" : "unavailable"
          }
        });
      })
      .catch((error) => {
        console.error("[YouTube Copilot] Transcript extraction failed:", error);
        sendResponse({ ok: false, error: "Transcript extraction failed." });
      });

    // Important: keep channel open for async sendResponse.
    return true;
  }

  if (message?.type === "GET_YOUTUBE_COPILOT_ANALYSIS") {
    // For the popup: just expose what we already have in state.
    // AI generation happens automatically via background.js after transcript fetch.
    if (videoData.aiAnalysis) {
      sendResponse({ ok: true, data: { status: "ready", aiResult: videoData.aiAnalysis } });
    } else if (videoData.status === "error") {
      sendResponse({ ok: true, data: { status: "error", error: videoData.error } });
    } else {
      sendResponse({ ok: true, data: { status: "loading" } });
    }
    return true;
  }
});

// Run once when the script first loads.
detectPageType();

// YouTube SPA navigation watcher.
// 1) Dispatch custom event from history methods.
const originalPushState = history.pushState;
history.pushState = function (...args) {
  originalPushState.apply(this, args);
  window.dispatchEvent(new Event("yt-url-maybe-changed"));
};

const originalReplaceState = history.replaceState;
history.replaceState = function (...args) {
  originalReplaceState.apply(this, args);
  window.dispatchEvent(new Event("yt-url-maybe-changed"));
};

let lastObservedUrl = window.location.href;
let urlCheckScheduled = false;

function scheduleUrlCheck() {
  if (urlCheckScheduled) {
    return;
  }
  urlCheckScheduled = true;
  window.requestAnimationFrame(() => {
    urlCheckScheduled = false;
    const currentUrl = window.location.href;
    if (currentUrl !== lastObservedUrl) {
      lastObservedUrl = currentUrl;
      checkVideoChange();
    }
  });
}

window.addEventListener("yt-url-maybe-changed", scheduleUrlCheck);
window.addEventListener("yt-navigate-start", scheduleUrlCheck);
window.addEventListener("yt-navigate-finish", scheduleUrlCheck);
window.addEventListener("yt-page-data-updated", scheduleUrlCheck);
window.addEventListener("spfdone", scheduleUrlCheck);
window.addEventListener("popstate", scheduleUrlCheck);

// 2) Interval fallback (SPA-safe even when events are missed).
window.setInterval(scheduleUrlCheck, 150);
