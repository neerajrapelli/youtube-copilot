const statusText = document.getElementById("statusText");
const videoTitleText = document.getElementById("videoTitleText");
const transcriptTimeline = document.getElementById("transcriptTimeline");
const transcriptPreviewText = document.getElementById("transcriptPreviewText");
const transcriptContainer = document.getElementById("transcriptContainer");
const transcriptToggleButton = document.getElementById("transcriptToggleButton");
const resultSection = document.getElementById("resultSection");
const topVerdictLabel = document.getElementById("topVerdictLabel");
const starRatingText = document.getElementById("starRatingText");
const topVerdictReason = document.getElementById("topVerdictReason");
const topReasonList = document.getElementById("topReasonList");
const signalChips = document.getElementById("signalChips");
const bestForList = document.getElementById("bestForList");
const viewerInsightsList = document.getElementById("viewerInsightsList");
const keyMomentsList = document.getElementById("keyMomentsList");
const transcriptIntelList = document.getElementById("transcriptIntelList");
const timeValueText = document.getElementById("timeValueText");
const shouldWatchCard = document.getElementById("shouldWatchCard");
const refreshButton = document.getElementById("refreshButton");
let lastActiveSegmentIndex = -1;
let latestSegments = [];
let latestActiveIndex = -1;
let latestTabId = null;
let renderedSignature = "";
let lastVideoUrl = "";
const injectionStateByTab = new Map();
const INJECTION_COOLDOWN_MS = 3000;
const RETRY_DELAYS_MS = [120, 250, 450];
let refreshTimer = 0;
let refreshQueued = false;
let isTranscriptOpen = false;

/**
 * Beginner note:
 * The popup does not automatically know page data.
 * It asks the content script for the latest analysis.
 */
async function loadAnalysisIntoPopup() {
  try {
    console.log("[YouTube Copilot] Popup opened.");
    const [activeTab] = await chrome.tabs.query({
      active: true,
      currentWindow: true
    });
    latestTabId = activeTab?.id || null;

    if (!activeTab || !activeTab.id || !activeTab.url) {
      statusText.textContent = "Open a YouTube video to analyze.";
      return;
    }

    const isVideoPage = activeTab.url.includes("youtube.com/watch");
    if (!isVideoPage) {
      statusText.textContent = "This is not a YouTube video page.";
      return;
    }

    statusText.textContent = "Analyzing this video...";

    // Read from one canonical state object.
    console.log("[YouTube Copilot] Popup sending message: GET_YOUTUBE_COPILOT_VIDEO_DATA");
    const response = await sendMessageWithRetry(activeTab.id, {
      type: "GET_YOUTUBE_COPILOT_VIDEO_DATA"
    });
    console.log("[YouTube Copilot] Popup received video data:", response);

    if (response?.ok === false && response?.error) {
      statusText.textContent = response.error;
      clearAnalysisUI();
      return;
    }

    const data = response?.data;
    if (!data) {
      statusText.textContent = "Could not read video state.";
      clearAnalysisUI();
      return;
    }

    if (data.url && data.url !== lastVideoUrl) {
      lastVideoUrl = data.url;
      clearAnalysisUI();
    }

    if (data.title) {
      videoTitleText.classList.remove("hidden");
      videoTitleText.textContent = `Title: ${data.title}`;
      // Instant feedback before AI/transcript completes.
      if (!data.aiAnalysis && data.status !== "error") {
        statusText.textContent = `Analyzing: ${data.title}`;
      }
    } else {
      // Important: clear stale title from previous video.
      videoTitleText.classList.add("hidden");
      videoTitleText.textContent = "";
    }

    if (data.infoMessage) {
      statusText.textContent = data.infoMessage;
    }

    latestSegments = Array.isArray(data.transcript) ? data.transcript : [];
    latestActiveIndex = Number.isInteger(data.currentSegmentIndex) ? data.currentSegmentIndex : -1;
    renderTranscriptTimeline(latestSegments, latestActiveIndex);

    if (data.status === "error") {
      // Hide stale AI cards when current video failed/changed.
      clearAnalysisUI();
      statusText.textContent = data.error || "Could not analyze transcript.";
      return;
    }

    const aiMatchesCurrentVideo = data.aiVideoUrl && data.aiVideoUrl === data.url;
    if (!data.aiAnalysis || !aiMatchesCurrentVideo) {
      // Current video is still loading/analyzing: never show previous video's AI.
      clearAnalysisUI();
      if (!data.infoMessage) {
        statusText.textContent = data.title ? `Analyzing: ${data.title}` : "Analyzing new video...";
      }
      return;
    }

    console.log("[YouTube Copilot] UI rendering");
    renderAnalysis(data.aiAnalysis);
  } catch (error) {
    console.error("YouTube Copilot popup error:", error);
    const message = String(error?.message || error || "");
    if (message.includes("Extension context invalidated")) {
      statusText.textContent = "Page changed. Reopen popup.";
      return;
    }
    if (message.includes("Receiving end does not exist")) {
      statusText.textContent = "Attaching to tab... please wait.";
      return;
    }
    statusText.textContent = "Could not load video data.";
  }
}

function requestPopupRefresh() {
  if (refreshQueued) {
    return;
  }
  refreshQueued = true;
  window.setTimeout(async () => {
    refreshQueued = false;
    await loadAnalysisIntoPopup();
  }, 80);
}

async function handleManualRefresh() {
  statusText.textContent = "Refreshing...";
  await loadAnalysisIntoPopup();
}

function renderTranscriptTimeline(segments, activeIndex) {
  if (!isTranscriptOpen) {
    transcriptContainer.classList.add("hidden");
    return;
  }

  if (!Array.isArray(segments) || !segments.length) {
    transcriptTimeline.classList.add("hidden");
    transcriptPreviewText.classList.remove("hidden");
    transcriptPreviewText.textContent = "Transcript timeline not available yet.";
    return;
  }

  transcriptPreviewText.classList.add("hidden");
  transcriptTimeline.classList.remove("hidden");

  const signature = JSON.stringify(segments.map((s) => [s.time, s.text]));
  if (signature !== renderedSignature) {
    renderedSignature = signature;
    transcriptTimeline.innerHTML = "";

    segments.forEach((segment, index) => {
      const row = document.createElement("div");
      row.className = "timeline-item";
      row.dataset.idx = String(index);
      row.dataset.seconds = String(segment.time);
      if (index === activeIndex) {
        row.classList.add("active");
      }

      const time = document.createElement("span");
      time.className = "timeline-time";
      time.textContent = formatSeconds(segment.time);

      const text = document.createElement("span");
      text.className = "timeline-text";
      text.textContent = segment.text;

      row.appendChild(time);
      row.appendChild(text);
      row.addEventListener("click", async () => {
        if (!latestTabId) {
          return;
        }
        await sendMessageWithRetry(latestTabId, {
          type: "SET_YOUTUBE_COPILOT_VIDEO_TIME",
          seconds: Number(row.dataset.seconds)
        });
      });
      transcriptTimeline.appendChild(row);
    });
  }

  if (activeIndex >= 0 && activeIndex !== lastActiveSegmentIndex) {
    const prev = transcriptTimeline.querySelector(".timeline-item.active");
    if (prev) {
      prev.classList.remove("active");
    }
    const activeEl = transcriptTimeline.querySelector(`.timeline-item[data-idx="${activeIndex}"]`);
    if (activeEl) {
      activeEl.classList.add("active");
    }
    lastActiveSegmentIndex = activeIndex;
  }
}

function handleTranscriptToggle() {
  isTranscriptOpen = !isTranscriptOpen;
  transcriptToggleButton.textContent = isTranscriptOpen ? "Hide raw transcript" : "View raw transcript";
  if (!isTranscriptOpen) {
    transcriptContainer.classList.add("hidden");
    return;
  }
  transcriptContainer.classList.remove("hidden");
  renderTranscriptTimeline(latestSegments, latestActiveIndex);
}

function formatSeconds(value) {
  const sec = Math.max(0, Math.floor(Number(value) || 0));
  const mm = String(Math.floor(sec / 60)).padStart(2, "0");
  const ss = String(sec % 60).padStart(2, "0");
  return `${mm}:${ss}`;
}

/**
 * Sends a message to content script.
 * If content script is not attached yet, inject it and retry once.
 */
async function sendMessageWithRetry(tabId, message) {
  try {
    return await chrome.tabs.sendMessage(tabId, message);
  } catch (error) {
    const errorMessage = String(error?.message || error);
    const missingReceiver = errorMessage.includes("Receiving end does not exist");

    if (!missingReceiver) {
      throw error;
    }

    const now = Date.now();
    const state = injectionStateByTab.get(tabId) || { inFlight: null, lastAttemptAt: 0 };
    const withinCooldown = now - state.lastAttemptAt < INJECTION_COOLDOWN_MS;

    if (!state.inFlight && !withinCooldown) {
      console.log("[YouTube Copilot] No receiver yet. Injecting content script...");
      state.lastAttemptAt = now;
      state.inFlight = chrome.scripting
        .executeScript({
          target: { tabId },
          files: ["content.js"]
        })
        .catch((injectionError) => {
          console.warn("[YouTube Copilot] Content script injection failed:", injectionError);
        })
        .finally(() => {
          const current = injectionStateByTab.get(tabId);
          if (current) {
            current.inFlight = null;
          }
        });
      injectionStateByTab.set(tabId, state);
    }

    if (state.inFlight) {
      await state.inFlight;
    }

    // Retry a few times with tiny backoff because YouTube SPA can reattach scripts asynchronously.
    for (const delayMs of RETRY_DELAYS_MS) {
      await delay(delayMs);
      try {
        return await chrome.tabs.sendMessage(tabId, message);
      } catch (retryError) {
        const retryMessage = String(retryError?.message || retryError);
        if (!retryMessage.includes("Receiving end does not exist")) {
          throw retryError;
        }
      }
    }

    return {
      ok: false,
      error: "Still attaching to this tab. Try refresh once if needed."
    };
  }
}

function delay(ms) {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function renderAnalysis(aiAnalysis) {
  const summary = Array.isArray(aiAnalysis.summary) ? aiAnalysis.summary : null;
  const score = aiAnalysis.score;
  const audience = aiAnalysis.audience;
  const viewerInsights = Array.isArray(aiAnalysis.viewerInsights) ? aiAnalysis.viewerInsights : [];
  const intelligence = aiAnalysis.channelIntelligence || null;
  const cultural = aiAnalysis.culturalContext || null;
  const format = aiAnalysis.formatPurpose || null;
  const fit = typeof aiAnalysis.viewerFit === "string" ? aiAnalysis.viewerFit : "";
  const verdict = typeof aiAnalysis.verdict === "string" ? aiAnalysis.verdict : "";
  const confidence = aiAnalysis.confidence || null;
  const evidence = Array.isArray(aiAnalysis.evidence) ? aiAnalysis.evidence : [];
  const keyMoments = Array.isArray(aiAnalysis.keyMoments) ? aiAnalysis.keyMoments : [];

  if (
    !summary ||
    summary.length !== 5 ||
    !Number.isInteger(score) ||
    !audience ||
    !intelligence ||
    !intelligence.channelType ||
    !intelligence.contentStyle ||
    !intelligence.audienceType ||
    !intelligence.intent ||
    !intelligence.clickbaitRisk ||
    !intelligence.context ||
    !cultural ||
    !cultural.industryUse ||
    !cultural.culturalRole ||
    !cultural.impactPattern ||
    !format ||
    !format.purpose ||
    !format.audienceBehavior ||
    !fit ||
    !verdict ||
    !confidence ||
    !Number.isFinite(Number(confidence.overall)) ||
    evidence.length < 2 ||
    viewerInsights.length < 3
  ) {
    statusText.textContent = "Invalid AI response";
    return;
  }

  statusText.textContent = "Analysis complete";
  resultSection.classList.remove("hidden");

  const verdictLine = buildDeterministicVerdictLine({
    score,
    clickbaitRisk: intelligence.clickbaitRisk,
    viewerFit: fit,
    intent: intelligence.intent,
    aiVerdict: verdict,
    evidence
  });

  renderShouldYouWatchUI({
    score,
    channelIntelligence: intelligence,
    culturalContext: cultural,
    formatPurpose: format,
    viewerFit: fit,
    verdict
  });

  const verdictLabel = getVerdictLabel(verdict);
  topVerdictLabel.textContent = getHeroHeading(verdictLabel);
  starRatingText.textContent = buildFiveStarRating(score);
  applyVerdictStyle(verdictLabel);
  topVerdictReason.textContent = buildDynamicVerdictReason({
    verdictLabel,
    evidence,
    viewerInsights,
    fallbackLine: verdictLine
  });
  applyEllipsisTooltip(topVerdictReason, topVerdictReason.textContent, topVerdictReason.textContent);
  topReasonList.innerHTML = "";
  summary.slice(0, 3).forEach((item) => {
    const li = document.createElement("li");
    const display = shortText(item, 95);
    li.textContent = display;
    applyEllipsisTooltip(li, item, display);
    topReasonList.appendChild(li);
  });

  bestForList.innerHTML = "";
  buildBestForBullets({ intelligence, fit, evidence }).forEach((line) => {
    const li = document.createElement("li");
    const display = shortText(line, 95);
    li.textContent = display;
    applyEllipsisTooltip(li, line, display);
    bestForList.appendChild(li);
  });

  viewerInsightsList.innerHTML = "";
  viewerInsights.slice(0, 3).forEach((item) => {
    const li = document.createElement("li");
    const display = shortText(item, 95);
    li.textContent = display;
    applyEllipsisTooltip(li, item, display);
    viewerInsightsList.appendChild(li);
  });

  keyMomentsList.innerHTML = "";
  const usableMoments = keyMoments
    .filter(
      (m) =>
        typeof m?.time === "string" &&
        m.time.trim() &&
        timestampToSeconds(m.time) > 0 &&
        typeof m?.reason === "string"
    )
    .slice(0, 3);

  if (!usableMoments.length) {
    const li = document.createElement("li");
    li.textContent = "No reliable timestamp moments detected for this video.";
    keyMomentsList.appendChild(li);
  }

  usableMoments.forEach((moment, index) => {
    const li = document.createElement("li");
    const seconds = timestampToSeconds(moment.time);
    const full = `${moment.time} -> ${moment.reason}`;
    const display = `${moment.time} -> ${shortText(moment.reason, 90)}`;
    li.textContent = display;
    applyEllipsisTooltip(li, full, display);
    li.style.cursor = "pointer";
    li.addEventListener("click", async () => {
      if (!latestTabId || !Number.isFinite(seconds) || seconds < 0) {
        return;
      }
      await sendMessageWithRetry(latestTabId, {
        type: "SET_YOUTUBE_COPILOT_VIDEO_TIME",
        seconds
      });
    });
    keyMomentsList.appendChild(li);
  });

  timeValueText.textContent = buildTimeValueLine({ score, keyMoments: usableMoments, verdictLabel });
  renderSignalChips({
    audienceType: intelligence.audienceType,
    clickbaitRisk: intelligence.clickbaitRisk,
    intent: intelligence.intent,
    score,
    verdictLabel
  });
  renderTranscriptIntelligence({
    summary,
    evidence,
    keyMoments: usableMoments
  });

}

function clearAnalysisUI() {
  resultSection.classList.add("hidden");
  shouldWatchCard.classList.add("hidden");
  shouldWatchCard.innerHTML = "";
  topVerdictLabel.classList.remove("verdict-watch", "verdict-maybe", "verdict-skip");
  topVerdictLabel.textContent = "";
  starRatingText.textContent = "";
  topVerdictReason.textContent = "";
  signalChips.innerHTML = "";
  topReasonList.innerHTML = "";
  bestForList.innerHTML = "";
  viewerInsightsList.innerHTML = "";
  keyMomentsList.innerHTML = "";
  transcriptIntelList.innerHTML = "";
  timeValueText.textContent = "";
}

function applyVerdictStyle(verdictLabel) {
  topVerdictLabel.classList.remove("verdict-watch", "verdict-maybe", "verdict-skip");
  if (verdictLabel === "WATCH") {
    topVerdictLabel.classList.add("verdict-watch");
    return;
  }
  if (verdictLabel === "SKIP") {
    topVerdictLabel.classList.add("verdict-skip");
    return;
  }
  topVerdictLabel.classList.add("verdict-maybe");
}

function renderShouldYouWatchUI(data) {
  const intelligence = data.channelIntelligence;
  const cultural = data.culturalContext;
  const format = data.formatPurpose;
  const verdictLine = buildDeterministicVerdictLine({
    score: data.score,
    clickbaitRisk: intelligence.clickbaitRisk,
    viewerFit: data.viewerFit,
    intent: intelligence.intent,
    aiVerdict: data.verdict
  });

  const blocks = [
    {
      title: "About This Content",
      lines: [
        `Style: ${intelligence.contentStyle}`,
        `Tone: ${intentToTone(intelligence.intent)}`,
        `Clickbait Risk: ${intelligence.clickbaitRisk}`
      ]
    },
    {
      title: "Bigger Context",
      lines: [
        `${cultural.culturalRole}`,
        `${format.purpose}`
      ]
    },
    {
      title: "Viewer Fit",
      lines: buildViewerFitList(intelligence, data.viewerFit)
    },
    {
      title: "Final Verdict",
      lines: [verdictLine]
    }
  ];

  shouldWatchCard.innerHTML = blocks
    .map(
      (block) => `
        <div class="should-watch-block">
          <h3 class="subsection-title">${escapeHtml(block.title)}</h3>
          <ul class="should-watch-list">
            ${block.lines
              .map((line) => {
                const display = shortText(line, 110);
                const hasEllipsis = display.includes("...");
                const title = hasEllipsis ? ` title="${escapeHtml(line)}"` : "";
                const cls = hasEllipsis ? " class=\"truncated-hint\"" : "";
                return `<li${title}${cls}>${escapeHtml(display)}</li>`;
              })
              .join("")}
          </ul>
        </div>
      `
    )
    .join("");
  shouldWatchCard.classList.remove("hidden");
}

function normalizeVerdictLine(verdict, clickbaitRisk) {
  const raw = String(verdict || "").toLowerCase();
  if (raw.includes("watch")) {
    return "WATCH - Good match if this content style fits your interests.";
  }
  if (raw.includes("skip")) {
    return "SKIP - Low relevance unless you specifically want this format.";
  }
  if (raw.includes("maybe")) {
    return "MAYBE - Worth trying if this topic aligns with your mood.";
  }
  if (String(clickbaitRisk || "").toLowerCase() === "high") {
    return "SKIP - Presentation is high-risk for overhype.";
  }
  return "MAYBE - Depends on your current viewing intent.";
}

function buildDeterministicVerdictLine({ score, clickbaitRisk, viewerFit, intent, aiVerdict, evidence }) {
  const numericScore = Number(score) || 0;
  const risk = String(clickbaitRisk || "").toLowerCase();
  const fit = String(viewerFit || "").toLowerCase();
  const intentText = String(intent || "").toLowerCase();
  const ai = String(aiVerdict || "").toLowerCase();

  let points = 0;

  // Score weight (0-10 -> -2..+2)
  if (numericScore >= 8) points += 2;
  else if (numericScore >= 6) points += 1;
  else if (numericScore >= 4) points += 0;
  else points -= 2;

  // Clickbait risk weight
  if (risk === "low") points += 1;
  else if (risk === "high") points -= 2;

  // Viewer fit relevance cues
  if (/(best suited|good fit|ideal|relevant|for .*fans|for .*learners)/.test(fit)) {
    points += 1;
  }
  if (/(niche|specific|only if|not for|limited appeal|mismatch)/.test(fit)) {
    points -= 1;
  }

  // Intent confidence (learning/info/debate tends to be higher utility)
  if (/(learning|debate|opinion)/.test(intentText)) {
    points += 1;
  } else if (/(entertainment)/.test(intentText)) {
    points += 0;
  }

  // AI verdict as weak tiebreaker only.
  if (ai.includes("watch")) points += 0.5;
  else if (ai.includes("skip")) points -= 0.5;

  const reason = shortText(String(evidence?.[0] || "").trim(), 80);
  const seed = `${lastVideoUrl}|${reason}|${numericScore}|${risk}`;
  if (points >= 2.5) {
    const variants = reason
      ? [`WATCH - ${reason}`, `WATCH - Strong value signal. ${reason}`, `WATCH - Likely worth your time. ${reason}`]
      : [
          "WATCH - High chance this is worth your time.",
          "WATCH - Strong value for the right audience.",
          "WATCH - Good time-to-insight ratio."
        ];
    return chooseVariant(variants, `${seed}|watch`);
  }
  if (points <= -0.5) {
    const variants = reason
      ? [`SKIP - ${reason}`, `SKIP - Weak value signal. ${reason}`, `SKIP - Likely a mismatch. ${reason}`]
      : [
          "SKIP - Likely low value for your time right now.",
          "SKIP - Better to watch only if this is your niche.",
          "SKIP - Weak relevance for most viewers."
        ];
    return chooseVariant(variants, `${seed}|skip`);
  }
  const variants = reason
    ? [`MAYBE - ${reason}`, `MAYBE - Mixed signal. ${reason}`, `MAYBE - Depends on your interest. ${reason}`]
    : [
        "MAYBE - Watch only if this topic is a priority for you.",
        "MAYBE - Moderate value; depends on your goals.",
        "MAYBE - Try a key moment first, then decide."
      ];
  return chooseVariant(variants, `${seed}|maybe`);
}

function getVerdictLabel(verdict) {
  const raw = String(verdict || "").toLowerCase();
  if (raw.includes("watch")) return "WATCH";
  if (raw.includes("skip")) return "SKIP";
  return "MAYBE";
}

function getHeroHeading(verdictLabel) {
  if (verdictLabel === "WATCH") return "🔥 WORTH WATCHING";
  if (verdictLabel === "SKIP") return "⛔ SKIP FOR NOW";
  return "🤔 MAYBE WATCH";
}

function compactVerdictReason(line) {
  const text = String(line || "").replace(/^(WATCH|MAYBE|SKIP)\s*-\s*/i, "");
  return shortText(text, 92);
}

function buildDynamicVerdictReason({ verdictLabel, evidence, viewerInsights, fallbackLine }) {
  const candidate = shortText(
    cleanEvidenceText(evidence?.[0]) ||
      cleanEvidenceText(viewerInsights?.[0]) ||
      compactVerdictReason(fallbackLine),
    95
  );
  if (verdictLabel === "WATCH") {
    return `High chance this is worth your time. ${candidate}`;
  }
  if (verdictLabel === "SKIP") {
    return `Low expected value for your time. ${candidate}`;
  }
  return `Depends on your interest level. ${candidate}`;
}

function buildBestForBullets({ intelligence, fit, evidence }) {
  const bullets = [];
  bullets.push(cleanEvidenceText(intelligence.audienceType));
  bullets.push(cleanEvidenceText(fit));
  if (evidence?.length) {
    bullets.push(cleanEvidenceText(evidence[0]));
  }
  return Array.from(new Set(bullets.filter(Boolean))).slice(0, 3);
}

function cleanEvidenceText(value) {
  const text = String(value || "").trim();
  if (!text) {
    return "";
  }
  return text
    .replace(/^Reason\s*\d+\s*based on[^:]*:\s*/i, "")
    .replace(/^Reason\s*\d+\s*:\s*/i, "")
    .replace(/^Based on[^:]*:\s*/i, "")
    .trim();
}

function buildTimeValueLine({ score, keyMoments, verdictLabel }) {
  const firstTime = keyMoments?.[0]?.time || "";
  const seed = `${lastVideoUrl}|${verdictLabel}|${firstTime}|${score}`;
  if (verdictLabel === "WATCH" && score >= 7) {
    const variants = firstTime
      ? [
          `Worth watching even if short on time. You can get the core value by ${firstTime}.`,
          `High time value: the main insight appears early (${firstTime}).`,
          `Time-efficient watch. Start at ${firstTime} for the key takeaway.`
        ]
      : [
          "Worth watching even if short on time. The core value appears early in the video.",
          "Time-efficient: you can extract value quickly from early segments.",
          "Good use of time if you want fast insight."
        ];
    return chooseVariant(variants, `${seed}|watch`);
  }
  if (verdictLabel === "SKIP") {
    return chooseVariant(
      [
        "Low time value unless this exact topic is your priority.",
        "Time value is limited for most viewers.",
        "Better to skip unless this topic is highly relevant to you."
      ],
      `${seed}|skip`
    );
  }
  const variants = firstTime
    ? [
        `Moderate time value. Try the first key moment (${firstTime}) and decide quickly.`,
        `Mixed value. Jump to ${firstTime} first, then continue if useful.`,
        `Reasonable value if you sample from ${firstTime} before committing.`
      ]
    : [
        "Moderate time value. Try the opening segment and decide quickly.",
        "Mixed value: sample the first part before watching fully.",
        "Decent value if this topic matches your current interest."
      ];
  return chooseVariant(variants, `${seed}|maybe`);
}

function intentToTone(intent) {
  if (intent === "Learning") return "Educational and practical";
  if (intent === "Debate") return "Discussion-driven";
  if (intent === "Opinion") return "Analytical with viewpoint";
  return "Entertainment-first commentary";
}

function buildViewerFitList(intelligence, fit) {
  const items = [shortText(fit, 90)];
  items.push(shortText(intelligence.audienceType, 90));
  items.push(shortText(intentToTone(intelligence.intent), 90));
  return items.slice(0, 4);
}

function renderSignalChips({ audienceType, clickbaitRisk, intent, score, verdictLabel }) {
  const chips = [
    `🎯 ${shortText(audienceType, 24)}`,
    `🧠 ${intent}`,
    `⚠️ ${clickbaitRisk} Clickbait`,
    score >= 7 ? "⚡ High Time Value" : "⏱ Moderate Time Value",
    verdictLabel === "WATCH" ? "✅ Strong Match" : verdictLabel === "SKIP" ? "🚫 Low Match" : "🤔 Conditional"
  ];
  signalChips.innerHTML = chips
    .map((chip) => `<span class="signal-chip">${escapeHtml(chip)}</span>`)
    .join("");
}

function renderTranscriptIntelligence({ summary, evidence, keyMoments }) {
  transcriptIntelList.innerHTML = "";
  const firstMoment = keyMoments?.[0];
  const secondMoment = keyMoments?.[1];
  const firstEvidence = evidence?.[0] || summary?.[0] || "";
  const secondEvidence = evidence?.[1] || summary?.[1] || "";
  const takeaway = summary?.[2] || summary?.[0] || "";

  if (!firstEvidence && !secondEvidence && !takeaway && !firstMoment && !secondMoment) {
    const li = document.createElement("li");
    li.textContent = "No curated transcript insights available yet.";
    transcriptIntelList.appendChild(li);
    return;
  }

  const fullItems = [
    firstEvidence ? `💡 Most Valuable Quote: ${cleanEvidenceText(firstEvidence)}` : "",
    secondEvidence ? `🟡 Strongest Argument: ${cleanEvidenceText(secondEvidence)}` : "",
    takeaway ? `🎯 Main Takeaway: ${takeaway}` : "",
    firstMoment ? `⚡ Skip Filler: Start at ${firstMoment.time}` : "",
    secondMoment ? `📌 Next Important Section: ${secondMoment.time}` : ""
  ].filter(Boolean);

  fullItems.slice(0, 5).forEach((fullText) => {
    const li = document.createElement("li");
    const isLong = fullText.length > 100;
    li.textContent = isLong ? truncateWithEllipsis(fullText, 100) : fullText;
    if (isLong) {
      li.title = fullText;
      li.classList.add("truncated-hint");
    }
    transcriptIntelList.appendChild(li);
  });
}

function chooseVariant(options, seed) {
  if (!Array.isArray(options) || !options.length) {
    return "";
  }
  const hash = String(seed || "")
    .split("")
    .reduce((acc, ch) => ((acc * 31 + ch.charCodeAt(0)) >>> 0), 7);
  return options[hash % options.length];
}

function buildFiveStarRating(scoreOutOfTen) {
  const score = Number(scoreOutOfTen);
  if (!Number.isFinite(score)) {
    return "";
  }
  const clamped = Math.min(10, Math.max(0, score));
  const outOfFive = Math.round(clamped / 2);
  const filled = "★".repeat(outOfFive);
  const empty = "☆".repeat(5 - outOfFive);
  return `${filled}${empty}`;
}

function shortText(value, maxLen) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  if (text.length <= maxLen) {
    return text;
  }
  return truncateWithEllipsis(text, maxLen);
}

function truncateWithEllipsis(text, maxLen) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) {
    return clean;
  }
  return `${clean.slice(0, Math.max(0, maxLen - 3)).trim()}...`;
}

function applyEllipsisTooltip(element, fullText, displayedText) {
  if (!element) return;
  const full = String(fullText || "").trim();
  const shown = String(displayedText || "").trim();
  if (shown.includes("...") && full) {
    element.title = full;
    element.classList.add("truncated-hint");
    return;
  }
  element.title = "";
  element.classList.remove("truncated-hint");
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

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

loadAnalysisIntoPopup();
chrome.runtime.onMessage.addListener((message) => {
  if (
    message?.type === "YOUTUBE_COPILOT_TRANSCRIPT_READY" ||
    message?.type === "YOUTUBE_COPILOT_ANALYSIS_READY" ||
    message?.type === "YOUTUBE_COPILOT_VIDEO_INFO"
  ) {
    requestPopupRefresh();
  }
});
refreshTimer = window.setInterval(loadAnalysisIntoPopup, 2000);
refreshButton?.addEventListener("click", handleManualRefresh);
transcriptToggleButton?.addEventListener("click", handleTranscriptToggle);
window.addEventListener("beforeunload", () => {
  window.clearInterval(refreshTimer);
});
