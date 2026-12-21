import { refreshDueGameStats } from "./game-stats.js";

const ALLOWED_ORIGINS = new Set([
  "https://steemgames.do2earn.dev",
  "https://do2earn.github.io",
  "https://do2earn.dev"
]);

function corsHeaders(request) {
  const origin = request.headers.get("Origin") || "";
  const headers = {
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  };
  if (ALLOWED_ORIGINS.has(origin)) headers["Access-Control-Allow-Origin"] = origin;
  return headers;
}

function json(request, body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...corsHeaders(request) }
  });
}


async function verifyVoteSignature(username, gameId, message, signature) {
 const lines=message.split("\n"), timestamp=Number(lines[3]?.replace("Timestamp: ","")), signedGameId=Number(lines[2]?.replace("Game ID: ","")), nonce=lines[4]?.replace("Nonce: ","");
 if(lines.length!==5||lines[0]!=="Steem Games Vote"||lines[1]!=="Account: "+username||signedGameId!==Number(gameId)||!Number.isFinite(timestamp)||Math.abs(Date.now()-timestamp)>300000||!/^[a-f0-9-]{16,}$/i.test(nonce||""))return false;
 const digest=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(message)), hash=[...new Uint8Array(digest)].map(b=>b.toString(16).padStart(2,"0")).join("");
 const rpcBody=JSON.stringify({jsonrpc:"2.0",method:"database_api.verify_signatures",params:{hash,signatures:[signature],required_owner:[],required_active:[],required_posting:[username],required_other:[]},id:1});
 for(const endpoint of ["https://api.steemit.com","https://api.justyy.com","https://steemd.steemworld.org"]){try{const response=await fetch(endpoint,{method:"POST",headers:{"Content-Type":"application/json"},body:rpcBody,signal:AbortSignal.timeout(7000)});const result=await response.json();if(result?.result?.valid===true)return true}catch{}}
 return false;
}

function decodePlatformPids(value) {
  if (Array.isArray(value)) return value.map(item => String(item).trim()).filter(Boolean);
  if (typeof value !== "string" || !value.trim()) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.map(item => String(item).trim()).filter(Boolean) : [];
  } catch {
    return [];
  }
}

function normalizeSteemApp(value) {
  return String(value || "").split("/")[0].trim().toLowerCase();
}

async function verifyPlatformReportRequest(body) {
  const username = String(body?.username || "").trim().toLowerCase();
  const message = body?.message;
  const signature = body?.signature;
  const payload = body?.payload;
  if (username !== "do2earn" || !payload || typeof payload !== "object" || Array.isArray(payload) ||
      typeof message !== "string" || message.length > 8192 || typeof signature !== "string" || signature.length > 256 || !signature) return null;
  const lines = message.split("\n");
  const timestamp = Number(lines[3]?.replace("Timestamp: ", ""));
  const nonce = lines[4]?.replace("Nonce: ", "");
  const signedPayloadHex = lines[5]?.replace("Payload: ", "");
  if (lines.length !== 6 || lines[0] !== "Do2Earn Admin Request" ||
      lines[1] !== "Account: do2earn" || lines[2] !== "Scope: steem-platforms-report" ||
      !Number.isFinite(timestamp) || Math.abs(Date.now() - timestamp) > 5 * 60 * 1000 ||
      !/^[a-f0-9-]{16,}$/i.test(nonce || "") || !/^[a-f0-9]+$/i.test(signedPayloadHex || "")) return null;
  const payloadHex = [...new TextEncoder().encode(JSON.stringify(payload))].map(byte => byte.toString(16).padStart(2, "0")).join("");
  if (payloadHex !== signedPayloadHex.toLowerCase()) return null;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(message));
  const hash = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
  const rpcBody = JSON.stringify({ jsonrpc: "2.0", method: "database_api.verify_signatures",
    params: { hash, signatures: [signature], required_owner: [], required_active: [],
      required_posting: ["do2earn"], required_other: [] }, id: 1 });
  for (const endpoint of ["https://api.steemit.com", "https://api.justyy.com", "https://steemd.steemworld.org"]) {
    try {
      const response = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json" },
        body: rpcBody, signal: AbortSignal.timeout(7000) });
      const result = await response.json();
      if (result?.result?.valid === true) return { nonce };
    } catch {}
  }
  return null;
}

async function auditReferenceSpeemPost(feedKeys, speemFeedKeys, startMs, endMs) {
  const author = "aviral123";
  const permlink = "steem-video-i-ground-the-lentils-in-the-machine";
  const endpoint = "https://sds.steemworld.org/posts_api/getPost/" +
    encodeURIComponent(author) + "/" + encodeURIComponent(permlink) + "/false";
  try {
    const response = await fetch(endpoint, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(7000) });
    if (!response.ok) return { status: "http_error", http_status: response.status };
    const data = await response.json();
    const result = data?.result;
    const cols = result?.cols;
    const row = Array.isArray(result?.rows) ? result.rows[0] : null;
    let post = result && !Array.isArray(result) && !cols ? result : null;
    if (row && cols && typeof cols === "object") {
      const value = key => Number.isInteger(cols[key]) ? row[cols[key]] : undefined;
      post = { author: value("author"), permlink: value("permlink"), created: value("created"), json_metadata: value("json_metadata"), parent_author: value("parent_author") };
    }
    if (!post || typeof post !== "object") return { status: "not_found_or_unrecognized_response" };
    let metadata = post.json_metadata;
    if (typeof metadata === "string") { try { metadata = JSON.parse(metadata); } catch { metadata = null; } }
    const createdValue = post.created;
    const createdMs = typeof createdValue === "number"
      ? (createdValue < 1000000000000 ? createdValue * 1000 : createdValue)
      : Date.parse(String(createdValue || ""));
    const rawApp = String(metadata?.app || "").trim();
    const inWindow = Number.isFinite(createdMs) && createdMs >= startMs && createdMs <= endMs;
    const referenceKey = author + "/" + permlink;
    const inFeed = feedKeys.has(referenceKey);
    const inSpeemFeed = speemFeedKeys.has(referenceKey);
    return {
      status: "ok",
      author: String(post.author || author),
      permlink: String(post.permlink || permlink),
      created: Number.isFinite(createdMs) ? new Date(createdMs).toISOString() : (createdValue || null),
      in_reporting_window: inWindow,
      app: rawApp || null,
      normalized_app: normalizeSteemApp(rawApp) || null,
      parent_author: post.parent_author ?? null,
      present_in_active_feed: inFeed,
      present_with_speem_app: inSpeemFeed
    };
  } catch (error) {
    return { status: "request_failed", error: error instanceof Error ? error.message : "unknown" };
  }
}


function platformPidMatchesText(text, pid) {
  const value = String(text || "");
  const needle = String(pid || "").trim().toLowerCase();
  if (!needle || needle.length < 3) return false;
  const escaped = needle.replace(/[.*+?^\${}()|[\]\\]/g, "\\$&");
  return new RegExp("(^|[^a-z0-9])" + escaped + "(?=$|[^a-z0-9])", "i").test(value);
}

function collectJsonStrings(value, output = []) {
  if (typeof value === "string") output.push(value);
  else if (Array.isArray(value)) for (const item of value) collectJsonStrings(item, output);
  else if (value && typeof value === "object") for (const item of Object.values(value)) collectJsonStrings(item, output);
  return output;
}
function platformPidMatchesPublisherContext(text, pid) {
  const value = String(text || "");
  const needle = String(pid || "").trim();
  if (!needle || needle.length < 3) return false;
  const escaped = needle.replace(/[.*+?^\${}()|[\]\\]/g, "\\function collectJsonStrings(value, output = []) {
  if (typeof value === "string") output.push(value);
  else if (Array.isArray(value)) for (const item of value) collectJsonStrings(item, output);
  else if (value && typeof value === "object") for (const item of Object.values(value)) collectJsonStrings(item, output);
  return output;
}
");
  const marker = "(?:posted|published|created|uploaded|shared)\\s+(?:with|via|using|from|on)\\s+(?:the\\s+)?";
  return new RegExp(marker + "\\[?" + escaped + "\\]?(?=$|[^a-z0-9])", "i").test(value);
}

function classifyPlatformSignals(metadata, body, pidEntries) {
  const appHits = new Set();
  const metadataOtherHits = new Set();
  const bodyMentionHits = new Set();
  const bodyPublisherHits = new Set();
  const rawApp = String(metadata?.app || "").trim();
  const normalizedApp = normalizeSteemApp(rawApp);
  const metadataWithoutApp = metadata && typeof metadata === "object" && !Array.isArray(metadata)
    ? Object.fromEntries(Object.entries(metadata).filter(([key]) => key.toLowerCase() !== "app"))
    : metadata;
  const metadataOtherText = metadataWithoutApp && typeof metadataWithoutApp === "object"
    ? collectJsonStrings(metadataWithoutApp).join(" ")
    : "";
  const bodyText = String(body || "");
  for (const entry of pidEntries) {
    if (normalizedApp && normalizedApp === entry.pid) appHits.add(entry.platform_id);
    if (metadataOtherText && platformPidMatchesText(metadataOtherText, entry.pid)) metadataOtherHits.add(entry.platform_id);
    if (bodyText && platformPidMatchesText(bodyText, entry.pid)) bodyMentionHits.add(entry.platform_id);
    if (bodyText && platformPidMatchesPublisherContext(bodyText, entry.pid)) bodyPublisherHits.add(entry.platform_id);
  }
  const methodConflict = (appHits.size > 0 && bodyPublisherHits.size > 0 &&
      (appHits.size !== bodyPublisherHits.size || [...appHits].some(id => !bodyPublisherHits.has(id)))) ||
    (appHits.size === 0 && metadataOtherHits.size > 0 && bodyPublisherHits.size > 0 &&
      (metadataOtherHits.size !== bodyPublisherHits.size || [...metadataOtherHits].some(id => !bodyPublisherHits.has(id)));
  const resolvedHits = appHits.size ? appHits : bodyPublisherHits.size ? bodyPublisherHits : metadataOtherHits;
  let attributionStatus = "unmatched";
  let platformId = null;
  let evidenceMethod = "none";
  if (methodConflict) attributionStatus = "conflict";
  else if (resolvedHits.size > 1) attributionStatus = "ambiguous";
  else if (resolvedHits.size === 1) {
    attributionStatus = "attributed";
    platformId = [...resolvedHits][0];
    evidenceMethod = appHits.size ? "json_metadata.app" : bodyPublisherHits.size ? "body_publisher_marker" : "json_metadata_other";
  }
  return {
    raw_app: rawApp || null, app_hits: appHits, metadata_other_hits: metadataOtherHits,
    metadata_hits: new Set([...appHits, ...metadataOtherHits]), body_hits: bodyMentionHits,
    body_publisher_hits: bodyPublisherHits, all_hits: new Set([...appHits, ...metadataOtherHits, ...bodyMentionHits]),
    attribution_status: attributionStatus, platform_id: platformId, evidence_method: evidenceMethod, method_conflict: methodConflict
  };
}

async function auditPlatformContentSignals(platforms, startMs, endMs) {
  const pidEntries = [];
  for (const platform of platforms) {
    for (const pid of decodePlatformPids(platform.pids)) {
      const normalized = normalizeSteemApp(pid);
      if (normalized.length >= 3) pidEntries.push({ platform_id: Number(platform.id), platform: platform.name, pid: normalized });
    }
  }
  const platformStats = new Map(platforms.map(platform => [Number(platform.id), {
    platform: platform.name, app_matches: 0, metadata_matches: 0, body_matches: 0,
    body_publisher_matches: 0, combined_matches: 0,
    conflicts: 0, ambiguous: 0, attributed: 0, unmatched: 0
  }]));
  const appEndpoints = ["https://api.steemit.com", "https://api.justyy.com", "https://steemd.steemworld.org"];
  const deadline = Date.now() + 12000;
  const maxPages = 20;
  const pageSize = 100;
  let cursor = { author: "", permlink: "" };
  let scanned = 0, inWindow = 0, pages = 0, complete = false, errors = [];
  const examples = [];
  const seen = new Set();
  const postAttributions = [];
  let referencePost = null;
  const referenceKey = "aviral123/steem-video-i-ground-the-lentils-in-the-machine";

  for (let page = 0; page < maxPages && Date.now() < deadline; page++) {
    const payload = {
      jsonrpc: "2.0",
      method: "condenser_api.get_discussions_by_created",
      params: [{ tag: "", limit: pageSize, truncate_body: 0, start_author: cursor.author, start_permlink: cursor.permlink }],
      id: 1
    };
    let discussions = null, lastError = null;
    for (const endpoint of appEndpoints) {
      try {
        const response = await fetch(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(Math.max(1000, Math.min(3500, deadline - Date.now())))
        });
        if (!response.ok) throw Error("HTTP_" + response.status);
        const data = await response.json();
        if (data?.error) throw Error("RPC_ERROR");
        if (!Array.isArray(data?.result)) throw Error("INVALID_RPC_RESPONSE");
        discussions = data.result;
        break;
      } catch (error) {
        lastError = error instanceof Error ? error.message : "unknown";
      }
    }
    if (!discussions) {
      errors.push(lastError || "RPC_UNAVAILABLE");
      break;
    }
    pages++;
    if (!discussions.length) { complete = true; break; }
    scanned += discussions.length;
    let oldestMs = Infinity;
    for (const post of discussions) {
      const author = String(post?.author || "").trim().replace(/^@+/, "").toLowerCase();
      const permlink = String(post?.permlink || "").trim();
      const key = author + "/" + permlink;
      if (!author || !permlink || seen.has(key)) continue;
      seen.add(key);
      const createdMs = Date.parse(String(post.created || ""));
      if (!Number.isFinite(createdMs)) continue;
      oldestMs = Math.min(oldestMs, createdMs);
      if (createdMs < startMs || createdMs > endMs) continue;
      inWindow++;

      let metadata = post.json_metadata;
      if (typeof metadata === "string") {
        try { metadata = JSON.parse(metadata); } catch { metadata = null; }
      }
      const signals = classifyPlatformSignals(metadata, post.body, pidEntries);
      const attributionStatus = signals.attribution_status;
      const platformId = signals.platform_id;
      for (const id of signals.all_hits) {
        const stat = platformStats.get(id);
        if (!stat) continue;
        stat.combined_matches++;
        if (signals.app_hits.has(id)) stat.app_matches++;
        if (signals.metadata_hits.has(id)) stat.metadata_matches++;
        if (signals.body_hits.has(id)) stat.body_matches++;
        if (signals.body_publisher_hits.has(id)) stat.body_publisher_matches++;
        if (attributionStatus === "conflict") stat.conflicts++;
        if (attributionStatus === "ambiguous") stat.ambiguous++;
        if (attributionStatus === "attributed" && platformId === id) stat.attributed++;
      }
      postAttributions.push({
        author, permlink, created: new Date(createdMs).toISOString(),
        platform_id: platformId, attribution_status: attributionStatus,
        evidence_method: signals.evidence_method
      });
      const appPlatforms = [...signals.app_hits].map(id => platformStats.get(id)?.platform).filter(Boolean);
      const metadataPlatforms = [...signals.metadata_hits].map(id => platformStats.get(id)?.platform).filter(Boolean);
      const bodyPlatforms = [...signals.body_hits].map(id => platformStats.get(id)?.platform).filter(Boolean);
      const bodyPublisherPlatforms = [...signals.body_publisher_hits].map(id => platformStats.get(id)?.platform).filter(Boolean);
      if (signals.all_hits.size && examples.length < 25) {
        examples.push({
          author, permlink, app: signals.raw_app,
          app_platforms: appPlatforms, metadata_platforms: metadataPlatforms,
          body_platforms: bodyPlatforms, body_publisher_platforms: bodyPublisherPlatforms,
          attribution_status: attributionStatus, evidence_method: signals.evidence_method,
          conflict: signals.method_conflict, ambiguous: attributionStatus === "ambiguous"
        });
      }
      if (key === referenceKey) {
        referencePost = {
          author, permlink, created: new Date(createdMs).toISOString(),
          app: signals.raw_app, app_platforms: appPlatforms,
          metadata_platforms: metadataPlatforms, body_platforms: bodyPlatforms,
          body_publisher_platforms: bodyPublisherPlatforms,
          attribution_status: attributionStatus, evidence_method: signals.evidence_method,
          platform: platformId === null ? null : (platformStats.get(platformId)?.platform || null)
        };
      }
    }
    const last = discussions[discussions.length - 1];
    const nextAuthor = String(last?.author || "").trim().replace(/^@+/, "").toLowerCase();
    const nextPermlink = String(last?.permlink || "").trim();
    if (!nextAuthor || !nextPermlink || (nextAuthor === cursor.author && nextPermlink === cursor.permlink)) {
      errors.push("PAGINATION_CURSOR_INVALID");
      break;
    }
    cursor = { author: nextAuthor, permlink: nextPermlink };
    if (oldestMs < startMs || discussions.length < pageSize) { complete = true; break; }
  }

  return {
    source: "condenser_api.get_discussions_by_created",
    status: errors.length ? "partial_or_unavailable" : complete ? "ok" : "incomplete",
    pages, scanned_rows: scanned, in_window_rows: inWindow,
    complete_24h_scan: complete,
    platforms: [...platformStats.values()].sort((a, b) => a.platform.localeCompare(b.platform)),
    attribution_summary: {
      attributed: postAttributions.filter(item => item.attribution_status === "attributed").length,
      conflicts: postAttributions.filter(item => item.attribution_status === "conflict").length,
      ambiguous: postAttributions.filter(item => item.attribution_status === "ambiguous").length,
      unmatched: postAttributions.filter(item => item.attribution_status === "unmatched").length,
      by_evidence: {
        json_metadata_app: postAttributions.filter(item => item.evidence_method === "json_metadata.app").length,
        body_publisher_marker: postAttributions.filter(item => item.evidence_method === "body_publisher_marker").length,
        json_metadata_other: postAttributions.filter(item => item.evidence_method === "json_metadata_other").length
      }
    },
    reference_post: referencePost,
    post_attributions: postAttributions,
    examples, errors
  };
}

async function generateSteemPlatformReport(db, onProgress = () => {}) {
  const endMs = Date.now();
  const startMs = endMs - 24 * 60 * 60 * 1000;
  const platformsResult = await db.prepare(
    "SELECT id, pids, name, url, logo, type, features, developers, curators FROM steemplatforms WHERE is_active = 1 ORDER BY name COLLATE NOCASE ASC"
  ).all();
  const platforms = platformsResult.results || [];
  if (!platforms.length) throw Error("NO_ACTIVE_PLATFORMS");
  onProgress(8, "Loaded active platform records and their database PID lists.");

  const pidOwners = new Map();
  const pidEntries = [];
  for (const platform of platforms) {
    for (const pid of decodePlatformPids(platform.pids)) {
      const normalized = normalizeSteemApp(pid);
      if (!normalized) continue;
      pidEntries.push({ platform_id: Number(platform.id), pid: normalized });
      if (pidOwners.has(normalized) && pidOwners.get(normalized) !== Number(platform.id)) {
        pidOwners.set(normalized, null);
      } else if (!pidOwners.has(normalized)) {
        pidOwners.set(normalized, Number(platform.id));
      }
    }
  }

  const counts = new Map(platforms.map(platform => [Number(platform.id), { posts: 0, authors: new Set() }]));
  const seenFeedPosts = new Set();
  let contentMethodConflicts = 0;
  let ambiguousPlatformSignals = 0;
  let unmatchedContentRows = 0;
  let duplicateFeedRows = 0;
  let bodyColumnAvailable = null;
  const diagnosticPlatforms = new Map(platforms.map(platform => [Number(platform.id), {
    id: Number(platform.id), name: platform.name, matched_rows: 0,
    root_posts: 0, replies: 0, unknown_parent_type: 0
  }]));
  const appStats = new Map();
  const speemSamples = [];
  const speemFeedKeys = new Set();
  let inWindowRows = 0;
  let rootPosts = 0;
  let replies = 0;
  let unknownParentRows = 0;
  let missingAppRows = 0;
  let invalidMetadataRows = 0;
  let parentAuthorColumnAvailable = null;
  const limit = 1000;
  const maxPages = 20;
  const scanDeadline = Date.now() + 25000;
  let offset = 0;
  let scanned = 0;
  let finished = false;

  for (let page = 0; page < maxPages; page++) {
    const remainingMs = scanDeadline - Date.now();
    if (remainingMs <= 0) throw Error("STEEMWORLD_SCAN_TIMEOUT");
    const endpoint = "https://sds.steemworld.org/feeds_api/getActivePostsByCreated/null/0/" + limit + "/" + offset;
    const response = await fetch(endpoint, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(Math.min(10000, remainingMs)) });
    if (!response.ok) throw Error("STEEMWORLD_HTTP_" + response.status);
    const data = await response.json();
    const result = data?.result;
    const rows = Array.isArray(result?.rows) ? result.rows : null;
    const cols = result?.cols;
    if (!rows || !cols || typeof cols !== "object") throw Error("STEEMWORLD_INVALID_RESPONSE");
    if (!rows.length) { finished = true; break; }
    const indexOf = key => Number.isInteger(cols[key]) ? cols[key] : null;
    const createdIndex = indexOf("created"), authorIndex = indexOf("author"), metadataIndex = indexOf("json_metadata");
    const parentAuthorIndex = indexOf("parent_author"), permlinkIndex = indexOf("permlink");
    const bodyIndex = indexOf("body");
    bodyColumnAvailable = bodyIndex !== null;
    parentAuthorColumnAvailable = parentAuthorIndex !== null;
    if (createdIndex === null || authorIndex === null || metadataIndex === null) throw Error("STEEMWORLD_REQUIRED_COLUMNS_MISSING");

    let oldestInPage = Infinity;
    for (const row of rows) {
      const createdRaw = Number(row[createdIndex]);
      const createdMs = createdRaw > 0 && createdRaw < 1000000000000 ? createdRaw * 1000 : createdRaw;
      if (!Number.isFinite(createdMs) || createdMs <= 0) continue;
      oldestInPage = Math.min(oldestInPage, createdMs);
      if (createdMs < startMs || createdMs > endMs) continue;

      const author = String(row[authorIndex] || "").trim().replace(/^@+/, "").toLowerCase();
      const permlink = permlinkIndex === null ? "" : String(row[permlinkIndex] || "").trim();
      const postKey = author && permlink ? author + "/" + permlink : "";
      if (postKey && seenFeedPosts.has(postKey)) { duplicateFeedRows++; continue; }
      if (postKey) seenFeedPosts.add(postKey);
      inWindowRows++;
      const parentAuthor = parentAuthorIndex === null ? null : String(row[parentAuthorIndex] || "").trim();
      const contentType = parentAuthorIndex === null ? "unknown" : (parentAuthor ? "reply" : "root");
      if (contentType === "root") rootPosts++;
      else if (contentType === "reply") replies++;
      else unknownParentRows++;

      let metadata = row[metadataIndex];
      let metadataValid = true;
      if (typeof metadata === "string") {
        try { metadata = JSON.parse(metadata); }
        catch { metadataValid = false; invalidMetadataRows++; }
      }
      if (!metadataValid || !metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
        if (metadataValid) invalidMetadataRows++;
        metadata = null;
      }

      const rawApp = String(metadata?.app || "").trim();
      const app = normalizeSteemApp(rawApp);
      if (!app) {
        missingAppRows++;
      } else {
        const ownerId = pidOwners.get(app);
        let appStat = appStats.get(app);
        if (!appStat) {
          appStat = { app, rows: 0, root_posts: 0, replies: 0, unknown_parent_type: 0,
            platform: ownerId ? (platforms.find(item => Number(item.id) === ownerId)?.name || null) : null,
            matched: ownerId !== undefined && ownerId !== null };
          appStats.set(app, appStat);
        }
        appStat.rows++;
        if (contentType === "root") appStat.root_posts++;
        else if (contentType === "reply") appStat.replies++;
        else appStat.unknown_parent_type++;

        if (ownerId !== undefined && ownerId !== null) {
          const platformDiagnostic = diagnosticPlatforms.get(ownerId);
          if (platformDiagnostic) {
            platformDiagnostic.matched_rows++;
            if (contentType === "root") platformDiagnostic.root_posts++;
            else if (contentType === "reply") platformDiagnostic.replies++;
            else platformDiagnostic.unknown_parent_type++;
          }
        }
        if (app === "speem" && author && permlinkIndex !== null) {
          const feedPermlink = String(row[permlinkIndex] || "");
          if (feedPermlink) speemFeedKeys.add(author + "/" + feedPermlink);
        }
        if (app === "speem" && speemSamples.length < 10) {
          speemSamples.push({
            author: author || null,
            permlink: permlinkIndex === null ? null : String(row[permlinkIndex] || "") || null,
            app: rawApp || null,
            content_type: contentType,
            parent_author: parentAuthor
          });
        }
      }

      // Prefer explicit publisher app IDs. Body text is attribution evidence only
      // when it uses a publisher context such as "Posted with [Platform]".
      // Generic mentions of platform names remain diagnostic, not attribution.
      if (!/^[a-z][a-z0-9.-]{1,14}[a-z0-9]$/.test(author)) continue;
      const bodyText = bodyIndex === null ? "" : String(row[bodyIndex] || "");
      const signals = classifyPlatformSignals(metadata, bodyText, pidEntries);
      if (signals.attribution_status === "conflict") { contentMethodConflicts++; continue; }
      if (signals.attribution_status === "ambiguous") { ambiguousPlatformSignals++; continue; }
      if (signals.attribution_status !== "attributed" || !Number.isInteger(signals.platform_id)) {
        unmatchedContentRows++;
        continue;
      }
      const bucket = counts.get(signals.platform_id);
      if (!bucket) continue;
      bucket.posts++;
      bucket.authors.add(author);
    }
    scanned += rows.length;
    offset += rows.length;
    const coveredMs = Math.max(0, Math.min(24 * 60 * 60 * 1000, endMs - oldestInPage));
    const scanPercent = 12 + Math.round((coveredMs / (24 * 60 * 60 * 1000)) * 54);
    onProgress(Math.min(66, scanPercent), "Scanning SteemWorld feed: " + scanned.toLocaleString("en-US") + " rows checked; covered the last " + Math.max(0, Math.min(24, Math.round(coveredMs / 3600000))) + " hours.");
    if (oldestInPage < startMs || rows.length < limit) { finished = true; break; }
  }

  if (!finished) throw Error("STEEMWORLD_SCAN_LIMIT_REACHED");
  onProgress(68, "Scanning created posts and combining them with the active feed.");
  const contentSignalAudit = await auditPlatformContentSignals(platforms, startMs, endMs);
  const auditPostAttributions = Array.isArray(contentSignalAudit.post_attributions) ? contentSignalAudit.post_attributions : [];
  const contentScanComplete = contentSignalAudit.status === "ok" && contentSignalAudit.complete_24h_scan === true;
  let supplementalPostsAdded = 0;
  let supplementalConflicts = 0;
  let supplementalAmbiguous = 0;
  let supplementalUnmatched = 0;
  let createdScanFeedOverlaps = 0;
  let createdScanNewCandidates = 0;
  const seenCombinedPosts = new Set(seenFeedPosts);
  if (contentScanComplete) {
    for (const item of auditPostAttributions) {
      const key = String(item.author || "").toLowerCase() + "/" + String(item.permlink || "");
      if (!item.author || !item.permlink) continue;
      if (seenCombinedPosts.has(key)) { createdScanFeedOverlaps++; continue; }
      createdScanNewCandidates++;
      seenCombinedPosts.add(key);
      if (item.attribution_status === "conflict") { supplementalConflicts++; continue; }
      if (item.attribution_status === "ambiguous") { supplementalAmbiguous++; continue; }
      if (item.attribution_status !== "attributed" || !Number.isInteger(item.platform_id)) {
        supplementalUnmatched++;
        continue;
      }
      const bucket = counts.get(item.platform_id);
      if (!bucket) { supplementalUnmatched++; continue; }
      bucket.posts++;
      bucket.authors.add(String(item.author).toLowerCase());
      supplementalPostsAdded++;
    }
  }
  const referenceSpeemPost = await auditReferenceSpeemPost(seenFeedPosts, speemFeedKeys, startMs, endMs);
  if (referenceSpeemPost.status === "ok") {
    const referenceKey = String(referenceSpeemPost.author || "aviral123").toLowerCase() + "/" + String(referenceSpeemPost.permlink || "steem-video-i-ground-the-lentils-in-the-machine");
    referenceSpeemPost.present_in_content_scan = auditPostAttributions.some(item =>
      (String(item.author || "").toLowerCase() + "/" + String(item.permlink || "")) === referenceKey
    );
    referenceSpeemPost.present_in_combined_sources = referenceSpeemPost.present_in_active_feed || referenceSpeemPost.present_in_content_scan;
    referenceSpeemPost.content_scan_attribution = contentSignalAudit.reference_post || null;
  }
  delete contentSignalAudit.post_attributions;
  const periodStart = new Date(startMs).toISOString();
  const periodEnd = new Date(endMs).toISOString();
  onProgress(70, "The 24-hour feed scan is complete. Saving platform statistics to D1.");
  const updates = platforms.map(platform => {
    const value = counts.get(Number(platform.id));
    return db.prepare(
      "UPDATE steemplatforms SET posts = ?, authors = ?, period_start = ?, period_end = ?, updated_at = datetime('now') WHERE id = ?"
    ).bind(value.posts, value.authors.size, periodStart, periodEnd, Number(platform.id));
  });
  await db.batch(updates);
  onProgress(82, "Platform statistics saved. Reading the updated records back from D1.");

  // Build the report from the persisted D1 records, not from in-memory scan data.
  const savedResult = await db.prepare(
    "SELECT id, name, url, logo, type, features, developers, curators, posts, authors, period_start, period_end, updated_at FROM steemplatforms WHERE is_active = 1 ORDER BY COALESCE(posts, 0) DESC, name COLLATE NOCASE ASC"
  ).all();
  const savedPlatforms = savedResult.results || [];
  if (savedPlatforms.length !== platforms.length) throw Error("PLATFORM_DATABASE_READBACK_INCOMPLETE");
  onProgress(88, "D1 read-back complete. Preparing the sorted report records.");

  return {
    period_start: periodStart,
    period_end: periodEnd,
    source: "SteemWorld active feed + condenser created-post scan",
    coverage: contentScanComplete ? "union of active feed rows and complete 24-hour created-post scan; created-post scan may not include replies" : "active feed only; supplemental created-post scan was not complete",
    scanned_posts: scanned,
    platforms: savedPlatforms,
    diagnostics: {
      scanned_rows: scanned,
      in_window_rows: inWindowRows,
      root_posts: rootPosts,
      replies,
      unknown_parent_type: unknownParentRows,
      missing_app_rows: missingAppRows,
      invalid_metadata_rows: invalidMetadataRows,
      parent_author_column_available: parentAuthorColumnAvailable,
      body_column_available: bodyColumnAvailable,
      content_attribution: {
        method: "publisher app ID, explicit publisher markers, and supporting JSON metadata signals",
        body_signal_available: bodyColumnAvailable === true,
        conflicts_excluded: contentMethodConflicts,
        ambiguous_rows_excluded: ambiguousPlatformSignals,
        unmatched_rows: unmatchedContentRows,
        duplicate_posts_skipped: duplicateFeedRows,
        supplemental_scan_applied: contentScanComplete,
        supplemental_posts_added: supplementalPostsAdded,
        supplemental_conflicts_excluded: supplementalConflicts,
        supplemental_ambiguous_excluded: supplementalAmbiguous,
        supplemental_unmatched: supplementalUnmatched,
        created_scan_feed_overlaps: createdScanFeedOverlaps,
        created_scan_new_candidates: createdScanNewCandidates,
        combined_unique_posts: seenCombinedPosts.size
      },
      platforms: [...diagnosticPlatforms.values()],
      apps: [...appStats.values()].sort((a, b) => b.rows - a.rows).slice(0, 40),
      speem_samples: speemSamples,
      reference_speem_post: referenceSpeemPost,
      content_signal_audit: contentSignalAudit
    }
  };
}

async function ensureVoteHistoryTable(db){await db.prepare("CREATE TABLE IF NOT EXISTS steemgames_votes (game_id INTEGER NOT NULL, username TEXT NOT NULL, vote_date TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')), UNIQUE(game_id, username, vote_date))").run();}
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    }
    if (!["GET", "POST"].includes(request.method)) {
      return json(request, { success: false, error: "METHOD_NOT_ALLOWED" }, 405);
    }
    if (!env.DB) {
      return json(request, { success: false, error: "DATABASE_BINDING_MISSING" }, 500);
    }

    try {

      if (url.pathname === "/api/vote-status" && request.method === "GET") {
        const username = String(url.searchParams.get("username") || "").trim().toLowerCase();
        if (!/^[a-z][a-z0-9.-]{2,31}$/i.test(username)) return json(request, { success: false, error: "INVALID_USERNAME" }, 400);
        await ensureVoteHistoryTable(env.DB);
        const result = await env.DB.prepare("SELECT game_id FROM steemgames_votes WHERE lower(username) = lower(?) AND vote_date = date('now')").bind(username).all();
        return json(request, { success: true, utc_date: new Date().toISOString().slice(0, 10), game_ids: (result.results || []).map(row => Number(row.game_id)) });
      }

      if (url.pathname === "/api/vote" && request.method === "POST") {
        let body; try { body = await request.json(); } catch { return json(request, { success:false,error:"INVALID_JSON" },400); }
        const username=String(body?.username||"").trim().toLowerCase(), gameId=Number(body?.gameId), message=body?.message, signature=body?.signature;
        if(!/^[a-z][a-z0-9.-]{2,31}$/i.test(username)||!Number.isInteger(gameId)||gameId<1||typeof message!=="string"||typeof signature!=="string")return json(request,{success:false,error:"INVALID_VOTE_REQUEST"},400);
        if(!await verifyVoteSignature(username,gameId,message,signature))return json(request,{success:false,error:"VOTE_SIGNATURE_INVALID"},403);
        await ensureVoteHistoryTable(env.DB);
        const reward=(crypto.getRandomValues(new Uint32Array(1))[0]%5)+1;
        const results=await env.DB.batch([
          env.DB.prepare("INSERT OR IGNORE INTO accounts (Username,D2E) VALUES (?,0)").bind(username),
          env.DB.prepare("INSERT OR IGNORE INTO steemgames_votes (game_id,username,vote_date) SELECT id,?,date('now') FROM steemgames WHERE id=? AND is_active=1").bind(username,gameId),
          env.DB.prepare("UPDATE steemgames SET votes=COALESCE(votes,0)+1, points=COALESCE(posts,0)+COALESCE(users,0)+(COALESCE(votes,0)+1)*0.1, updated_at=datetime('now') WHERE id=? AND is_active=1 AND changes()=1").bind(gameId),
          env.DB.prepare("UPDATE accounts SET D2E=COALESCE(D2E,0)+? WHERE lower(Username)=lower(?) AND changes()=1").bind(reward,username),
          env.DB.prepare("SELECT Username,COALESCE(D2E,0) AS D2E FROM accounts WHERE lower(Username)=lower(?) LIMIT 1").bind(username),
          env.DB.prepare("SELECT id,game_name,votes,points FROM steemgames WHERE id=?").bind(gameId)
        ]);
        if(Number(results[1]?.meta?.changes||0)!==1)return json(request,{success:false,error:"ALREADY_VOTED_TODAY"},409);
        if(Number(results[3]?.meta?.changes||0)!==1)return json(request,{success:false,error:"REWARD_CREDIT_FAILED"},500);
        return json(request,{success:true,reward,account:results[4]?.results?.[0]||null,game:results[5]?.results?.[0]||null});
      }

      if (url.pathname === "/api/admin/game" && request.method === "POST") {
        let body;
        try { body = await request.json(); } catch { return json(request, { success: false, error: "INVALID_JSON" }, 400); }
        const { username, gameId, fields, message, signature } = body || {};
        if (String(username || "").toLowerCase() !== "do2earn" || !Number.isInteger(Number(gameId)) ||
            !fields || typeof fields !== "object" || typeof message !== "string" || typeof signature !== "string") {
          return json(request, { success: false, error: "INVALID_ADMIN_REQUEST" }, 400);
        }
        const messageLines = message.split("\n");
        const timestamp = Number(messageLines[3]?.replace("Timestamp: ", ""));
        const signedGameId = Number(messageLines[2]?.replace("Game ID: ", ""));
        const nonce = messageLines[4]?.replace("Nonce: ", "");
        const signedPayloadHex = messageLines[5]?.replace("Payload: ", "");
        if (messageLines.length !== 6 || messageLines[0] !== "Steem Games Admin Edit" ||
            messageLines[1] !== "Account: do2earn" || signedGameId !== Number(gameId) ||
            !Number.isFinite(timestamp) || Math.abs(Date.now() - timestamp) > 5 * 60 * 1000 ||
            !/^[a-f0-9-]{16,}$/i.test(nonce || "") || !/^[a-f0-9]+$/i.test(signedPayloadHex || "")) {
          return json(request, { success: false, error: "INVALID_OR_EXPIRED_SIGNATURE_MESSAGE" }, 400);
        }
        const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(message));
        const hash = [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, "0")).join("");
        const rpcBody = JSON.stringify({ jsonrpc: "2.0", method: "database_api.verify_signatures", params: { hash, signatures: [signature], required_owner: [], required_active: [], required_posting: ["do2earn"], required_other: [] }, id: 1 });
        let verified = false;
        for (const endpoint of ["https://api.steemit.com", "https://api.justyy.com", "https://steemd.steemworld.org"]) {
          try {
            const response = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: rpcBody, signal: AbortSignal.timeout(7000) });
            const result = await response.json();
            if (result?.result?.valid === true) { verified = true; break; }
          } catch {}
        }
        if (!verified) return json(request, { success: false, error: "ADMIN_SIGNATURE_INVALID" }, 403);
        const payload = JSON.stringify(fields);
        const payloadHex = [...new TextEncoder().encode(payload)].map(b => b.toString(16).padStart(2, "0")).join("");
        if (payloadHex !== signedPayloadHex.toLowerCase()) return json(request, { success: false, error: "SIGNED_PAYLOAD_MISMATCH" }, 400);
        const allowed = ["game_name", "game_logo", "points", "posts", "votes", "users", "tag", "developer", "genres", "about", "website_url", "is_active", "created_at", "stats_synced_at"];
        const updates = allowed.filter(key => Object.prototype.hasOwnProperty.call(fields, key));
        const numericFields = ["points", "posts", "votes", "users"];
        if (!updates.length ||
            updates.some(key => numericFields.includes(key) ? !Number.isFinite(Number(fields[key])) || Number(fields[key]) < 0 :
              key === "is_active" ? ![0, 1, "0", "1"].includes(fields[key]) :
              ["created_at", "stats_synced_at"].includes(key) ? fields[key] !== null && typeof fields[key] !== "string" :
              typeof fields[key] !== "string") ||
            ("points" in fields && !Number.isFinite(Number(fields.points)))) {
          return json(request, { success: false, error: "INVALID_GAME_FIELDS" }, 400);
        }
        const sets = updates.map(key => key + " = ?").join(", ");
        const values = updates.map(key => numericFields.includes(key) ? Number(fields[key]) :
          key === "is_active" ? Number(fields[key]) :
          ["created_at", "stats_synced_at"].includes(key) ? (fields[key] || null) : String(fields[key] ?? "").trim());
        const result = await env.DB.prepare("UPDATE steemgames SET " + sets + ", updated_at = datetime('now') WHERE id = ?").bind(...values, Number(gameId)).run();
        if (!result.meta?.changes) return json(request, { success: false, error: "GAME_NOT_FOUND" }, 404);
        const game = await env.DB.prepare("SELECT id, game_name, game_logo, points, posts, votes, users, tag, developer, genres, about, website_url, is_active, created_at, updated_at, stats_synced_at FROM steemgames WHERE id = ?").bind(Number(gameId)).first();
        return json(request, { success: true, game });
      }


      if (url.pathname === "/api/admin/platform-report" && request.method === "POST") {
        let body;
        try { body = await request.json(); } catch { return json(request, { success: false, error: "INVALID_JSON" }, 400); }
        if (!body?.payload || typeof body.payload !== "object" || Array.isArray(body.payload) ||
            body.payload.action !== "generate" || body.payload.period_hours !== 24 ||
            Object.keys(body.payload).length !== 2) {
          return json(request, { success: false, error: "INVALID_REPORT_PAYLOAD" }, 400);
        }
        const verified = await verifyPlatformReportRequest(body);
        if (!verified) return json(request, { success: false, error: "ADMIN_SIGNATURE_INVALID" }, 403);
        await env.DB.prepare(
          "CREATE TABLE IF NOT EXISTS steemplatform_report_nonces (nonce TEXT PRIMARY KEY, created_at TEXT NOT NULL DEFAULT (datetime('now')))"
        ).run();
        await env.DB.prepare("DELETE FROM steemplatform_report_nonces WHERE created_at < datetime('now', '-1 day')").run();
        const nonceResult = await env.DB.prepare(
          "INSERT OR IGNORE INTO steemplatform_report_nonces (nonce) VALUES (?)"
        ).bind(verified.nonce).run();
        if (Number(nonceResult.meta?.changes || 0) !== 1) {
          return json(request, { success: false, error: "ADMIN_REQUEST_REPLAYED" }, 409);
        }

        const encoder = new TextEncoder();
        const stream = new ReadableStream({
          start(controller) {
            const send = value => controller.enqueue(encoder.encode(JSON.stringify(value) + "\n"));
            (async () => {
              try {
                send({ type: "progress", percent: 5, stage: "Admin signature verified. Loading platform records from D1." });
                const report = await generateSteemPlatformReport(env.DB, (percent, stage) =>
                  send({ type: "progress", percent, stage })
                );
                send({ type: "result", success: true, report });
              } catch (error) {
                const code = error instanceof Error ? error.message : "PLATFORM_REPORT_FAILED";
                console.error("Steem Platforms report generation failed", { code });
                send({ type: "error", success: false, error: code });
              } finally {
                controller.close();
              }
            })();
          }
        });
        return new Response(stream, {
          status: 200,
          headers: { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store", ...corsHeaders(request) }
        });
      }

      if (url.pathname === "/api/account") {
        const username = String(url.searchParams.get("username") || "").trim();
        if (!/^[a-z][a-z0-9.-]{2,31}$/i.test(username)) {
          return json(request, { success: false, error: "INVALID_USERNAME" }, 400);
        }
        const account = await env.DB.prepare(
          "SELECT Username, COALESCE(D2E, 0) AS D2E FROM accounts WHERE lower(Username) = lower(?) LIMIT 1"
        ).bind(username).first();
        return json(request, {
          success: true,
          account: account || { Username: username, D2E: 0 }
        });
      }

      if (url.pathname === "/api/platforms" && request.method === "GET") {
        const result = await env.DB.prepare(
          "SELECT id, pids, name, logo, url, type, features, developers, curators, community, socials, is_active, posts, authors, period_start, period_end, updated_at FROM steemplatforms WHERE is_active = 1 ORDER BY name COLLATE NOCASE ASC"
        ).all();
        return json(request, {
          success: true,
          platforms: result.results || []
        });
      }

      if (url.pathname === "/api/games") {
        const includeInactive = url.searchParams.get("include_inactive") === "1";
        const query = includeInactive
          ? "SELECT id, game_name, game_logo, points, posts, votes, users, tag, developer, genres, about, website_url, is_active, stats_synced_at FROM steemgames ORDER BY game_name COLLATE NOCASE ASC"
          : "SELECT id, game_name, game_logo, points, posts, votes, users, tag, developer, genres, about, website_url, is_active, stats_synced_at FROM steemgames WHERE is_active = 1 ORDER BY points DESC, game_name COLLATE NOCASE ASC";
        const result = await env.DB.prepare(query).all();
        const meta = await env.DB.prepare(
          "SELECT last_points_updated_at FROM steemgames_stats_meta WHERE id = 1"
        ).first().catch(() => null);
        return json(request, {
          success: true,
          stats_engine: "steemworld-offset-v4",
          last_points_updated_at: meta?.last_points_updated_at || null,
          games: result.results || []
        });
      }

      if (url.pathname === "/api/stats") {
        const result = await env.DB.prepare(
          "SELECT COUNT(*) AS games, COALESCE(SUM(users), 0) AS players, COALESCE(SUM(posts), 0) AS posts, COALESCE(SUM(votes), 0) AS votes FROM steemgames WHERE is_active = 1"
        ).first();
        return json(request, { success: true, stats: result || { games: 0, players: 0, posts: 0, votes: 0 } });
      }

      return json(request, { success: false, error: "NOT_FOUND" }, 404);
    } catch (error) {
      console.error("Steem Games API database query failed", {
        path: url.pathname,
        message: error instanceof Error ? error.message : String(error)
      });
      return json(request, { success: false, error: "DATABASE_QUERY_FAILED" }, 500);
    }
  },

  scheduled(controller, env, ctx) {
    if (!env.DB) {
      console.error("Steem Games scheduled sync failed: D1 binding DB is missing");
      return;
    }
    ctx.waitUntil((async () => {
      try {
        const result = await refreshDueGameStats(env.DB);
        console.log("Steem Games scheduled statistics sync", JSON.stringify({
          scheduledTime: new Date(controller.scheduledTime).toISOString(),
          cron: controller.cron,
          ...result
        }));
      } catch (error) {
        console.error("Steem Games scheduled statistics sync failed", {
          message: error instanceof Error ? error.message : String(error)
        });
      }
    })());
  }
};
