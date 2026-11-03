import Innertube, {
  ClientType,
  Constants,
  JsAnalyzer,
  JsExtractor,
  JsMatchers,
  Platform,
  Player,
  Utils,
} from "youtubei.js/web.bundle";
import {
  CustomEvent,
  File,
  FormData,
  Headers,
  ReadableStream,
  Request,
  Response,
  base64ToBytes,
  bytesToBase64,
  fetch,
  installWebPlatform,
} from "./web-platform.js";
import { applyGvsPoToken } from "./stream-url.js";

const RUNTIME_VERSION = "18.0.0";
const SUPPORTED_AUDIO_MIME_TYPES = new Set([
  "audio/mp4",
  "audio/webm",
  "audio/ogg",
  "audio/mpeg",
  "audio/3gpp",
]);
const ANONYMOUS_CLIENT = "VISIONOS";
const AUTHENTICATED_CLIENT = "WEB_CREATOR";
const AUTHENTICATED_CLIENT_VERSION = "1.20260708.06.00";
// youtubei.js client key for WEB_REMIX (YouTube Music). It is the only client that exposes the
// premium >160 kbps audio itags (141 AAC 256k, 774 Opus ~290k) to Premium accounts; WEB_CREATOR
// caps at itag 251 (~146 kbps average).
const AUTHENTICATED_MUSIC_CLIENT = "YTMUSIC";
const PREMIUM_AUDIO_ITAGS = new Set([141, 774]);
// googlevideo can answer WEB_REMIX stream URLs with HTTP 403 even though the player request
// succeeded. After this many consecutive rejected WEB_REMIX streams the music client is skipped
// for the rest of the session, so every later resolution goes straight to WEB_CREATOR.
const MUSIC_CLIENT_REJECTION_LIMIT = 2;
// Player identities tried, in order, once the primary client refuses a video (playability status),
// returns no direct audio format, or yields a URL that cannot be deciphered. Music videos and user
// uploads are served per client, so one client's refusal does not make the video unplayable. These
// are requested through an anonymous session: they reject web cookie authentication, so their
// stream URLs carry no GVS PoToken. googlevideo may then serve only the first megabyte of them,
// which is why each one is probed past that window (see isStreamServed) before it is returned.
const ANONYMOUS_FALLBACK_CLIENTS = ["ANDROID_VR", "VISIONOS", "TV", "WEB_EMBEDDED"];
// Clients whose stream URLs are signed by the web player script, so the player request must carry
// its signature timestamp.
const PLAYER_SCRIPT_CLIENTS = new Set([
  AUTHENTICATED_CLIENT,
  AUTHENTICATED_MUSIC_CLIENT,
  "TV",
  "WEB_EMBEDDED",
]);
// STREAM_REJECTED: the primary client resolved a URL that googlevideo refused (see resolvePrepared).
const CLIENT_FALLBACK_FAILURE_KINDS = new Set([
  "UNAVAILABLE",
  "NO_FORMAT",
  "DECIPHER",
  "STREAM_REJECTED",
]);
const CATALOG_DURATION_TOLERANCE_SECONDS = 2;
const MAX_CATALOG_REPLACEMENT_CANDIDATES = 5;
const AUTH_COOKIE_NAMES = ["SAPISID", "__Secure-3PAPISID", "__Secure-1PAPISID"];
const FAILURE_KINDS = new Set([
  "LOGIN_REQUIRED",
  "UNAVAILABLE",
  "NO_FORMAT",
  "PO_TOKEN",
  "DECIPHER",
  "NETWORK",
  "HTTP",
  "TIMEOUT",
  "INVALID_RESPONSE",
  "INTERNAL",
  "STREAM_REJECTED",
]);

installWebPlatform();
Constants.CLIENTS.WEB_CREATOR.VERSION = AUTHENTICATED_CLIENT_VERSION;

class AndroidCache {
  get cache_dir() {
    return "android";
  }

  async get(key) {
    const encoded = await globalThis.__archiveTuneCacheRead(String(key));
    return encoded ? base64ToBytes(encoded).buffer : undefined;
  }

  async set(key, value) {
    const bytes = value instanceof ArrayBuffer ? new Uint8Array(value) : new Uint8Array(value.buffer);
    await globalThis.__archiveTuneCacheWrite(
      JSON.stringify({ key: String(key), value: bytesToBase64(bytes) }),
    );
  }

  async remove(key) {
    await globalThis.__archiveTuneCacheRemove(String(key));
  }
}

Platform.load({
  runtime: "unknown",
  server: true,
  Cache: AndroidCache,
  sha1Hash: globalThis.__archiveTuneSha1,
  uuidv4: globalThis.__archiveTuneUuid,
  eval(data, environment) {
    const names = Object.keys(environment || {});
    const values = names.map((name) => environment[name]);
    return new Function(...names, `"use strict";\n${data.output}`)(...values);
  },
  fetch,
  Request,
  Response,
  Headers,
  FormData,
  File,
  ReadableStream,
  CustomEvent,
});

let session;
let sessionIdentity;
let catalogSession;
let catalogSessionIdentity;
let anonymousSession;
let anonymousSessionIdentity;
let stagedPlayerId;
let stagedPlayerSource;
let musicClientRejections = 0;

function normalizedString(value) {
  const normalized = typeof value === "string" ? value.trim() : "";
  return normalized || undefined;
}

function cookieValue(cookie, name) {
  const prefix = `${name}=`;
  for (const entry of cookie.split(";")) {
    const normalized = entry.trim();
    if (!normalized.startsWith(prefix)) continue;
    return normalizedString(normalized.slice(prefix.length));
  }
  return undefined;
}

function youtubeiCookie(value) {
  const cookie = normalizedString(value);
  if (!cookie || cookieValue(cookie, AUTH_COOKIE_NAMES[0])) return cookie;
  const authenticationValue = AUTH_COOKIE_NAMES
    .slice(1)
    .map((name) => cookieValue(cookie, name))
    .find(Boolean);
  return authenticationValue ? `${cookie}; SAPISID=${authenticationValue}` : cookie;
}

function delegatedSessionId(value) {
  const dataSyncId = normalizedString(value);
  if (!dataSyncId) return undefined;
  const separatorIndex = dataSyncId.indexOf("||");
  if (separatorIndex <= 0 || separatorIndex + 2 >= dataSyncId.length) return undefined;
  return normalizedString(dataSyncId.slice(0, separatorIndex));
}

function createSessionIdentity(request) {
  return JSON.stringify({
    authFingerprint: request.authFingerprint,
    cookie: request.cookie,
    visitorData: request.visitorData,
    dataSyncId: request.dataSyncId,
    sessionPoToken: request.sessionPoToken,
    language: request.language,
    location: request.location,
    timezone: request.timezone,
  });
}

async function getSession(request) {
  const identity = createSessionIdentity(request);
  if (session && identity === sessionIdentity) return session;
  const cookie = youtubeiCookie(request.cookie);
  const authenticated = Boolean(cookie);
  session = await Innertube.create({
    cache: new AndroidCache(),
    client_type: authenticated ? ClientType.WEB_CREATOR : ClientType.VISIONOS,
    cookie,
    visitor_data: normalizedString(request.visitorData),
    on_behalf_of_user: authenticated ? delegatedSessionId(request.dataSyncId) : undefined,
    po_token: authenticated ? normalizedString(request.sessionPoToken) : undefined,
    lang: normalizedString(request.language) || "en",
    location: normalizedString(request.location) || "US",
    timezone: normalizedString(request.timezone) || "UTC",
    generate_session_locally: true,
    retrieve_innertube_config: false,
    retrieve_player: false,
    enable_session_cache: false,
    fetch,
  });
  sessionIdentity = identity;
  stagedPlayerId = undefined;
  stagedPlayerSource = undefined;
  musicClientRejections = 0;
  return session;
}

function createCatalogSessionIdentity(request) {
  return JSON.stringify({
    language: request.language,
    location: request.location,
    timezone: request.timezone,
  });
}

async function getCatalogSession(request) {
  const identity = createCatalogSessionIdentity(request);
  if (catalogSession && identity === catalogSessionIdentity) return catalogSession;
  catalogSession = await Innertube.create({
    cache: new AndroidCache(),
    client_type: ClientType.MUSIC,
    lang: normalizedString(request.language) || "en",
    location: normalizedString(request.location) || "US",
    timezone: normalizedString(request.timezone) || "UTC",
    generate_session_locally: true,
    retrieve_innertube_config: false,
    retrieve_player: false,
    enable_session_cache: false,
    fetch,
  });
  catalogSessionIdentity = identity;
  return catalogSession;
}

function createAnonymousSessionIdentity(request) {
  return JSON.stringify({
    visitorData: request.visitorData,
    language: request.language,
    location: request.location,
    timezone: request.timezone,
  });
}

// Logged-out session for the fallback clients of a logged-in listener. Requests without a cookie
// are never signed by the Android HTTP bridge, so these stay anonymous.
async function getAnonymousSession(request) {
  const identity = createAnonymousSessionIdentity(request);
  if (anonymousSession && identity === anonymousSessionIdentity) return anonymousSession;
  anonymousSession = await Innertube.create({
    cache: new AndroidCache(),
    client_type: ClientType.VISIONOS,
    visitor_data: normalizedString(request.visitorData),
    lang: normalizedString(request.language) || "en",
    location: normalizedString(request.location) || "US",
    timezone: normalizedString(request.timezone) || "UTC",
    generate_session_locally: true,
    retrieve_innertube_config: false,
    retrieve_player: false,
    enable_session_cache: false,
    fetch,
  });
  anonymousSessionIdentity = identity;
  return anonymousSession;
}

function bitrateOf(format) {
  return Number(format.average_bitrate || format.bitrate || 0);
}

function sampleRateOf(format) {
  return Number(format.audio_sample_rate || 0);
}

function isEligibleAudioFormat(format) {
  const mimeType = String(format.mime_type || "").split(";", 1)[0].toLowerCase();
  return Boolean(format.has_audio) &&
    !format.has_video &&
    !format.is_type_otf &&
    !format.fair_play_key_uri &&
    !format.drm_track_type &&
    !(format.drm_families && format.drm_families.length) &&
    SUPPORTED_AUDIO_MIME_TYPES.has(mimeType) &&
    Boolean(format.url || format.signature_cipher || format.cipher);
}

function compareFormats(first, second) {
  return bitrateOf(first) - bitrateOf(second) ||
    sampleRateOf(first) - sampleRateOf(second) ||
    String(first.itag).localeCompare(String(second.itag));
}

function preferredFormat(formats, request) {
  const effectiveQuality = request.quality === "AUTO"
    ? request.networkMetered ? "HIGH" : "HIGHEST"
    : request.quality;
  const target = effectiveQuality === "LOW" ? 70000 : effectiveQuality === "HIGH" ? 160000 : null;
  if (target === null) return formats[formats.length - 1];
  const notAboveTarget = formats.filter((format) => bitrateOf(format) <= target);
  return notAboveTarget.length ? notAboveTarget[notAboveTarget.length - 1] : formats[0];
}

function selectedFormat(formats, request) {
  const sorted = [...formats].sort(compareFormats);
  const pinned = request.pinnedItag
    ? sorted.find((format) => Number(format.itag) === Number(request.pinnedItag))
    : undefined;
  if (pinned) return pinned;
  const original = sorted.filter((format) => format.is_original);
  const primary = original.length ? original : sorted;
  return preferredFormat(primary, request);
}

function formatNeedsPlayer(format) {
  if (format.signature_cipher || format.cipher) return true;
  const url = normalizedString(format.url);
  if (!url) return false;
  return new URL(url).searchParams.has("n");
}

function playerError(message, kind, httpStatus) {
  const error = new Error(message);
  error.kind = kind;
  if (httpStatus) error.httpStatus = httpStatus;
  return error;
}

async function getCurrentPlayerId() {
  const response = await fetch(new URL("/iframe_api", Constants.URLS.YT_BASE));
  if (!response.ok) {
    throw playerError(
      `youtubei.js player ID request failed with HTTP ${response.status}`,
      "HTTP",
      response.status,
    );
  }
  const source = await response.text();
  const playerId = /player\\\/([A-Za-z0-9._-]+)\\\//.exec(source)?.[1];
  if (!playerId) {
    throw playerError("youtubei.js could not extract the current player ID", "DECIPHER");
  }
  return playerId;
}

async function downloadPlayerSource(playerId) {
  const url = new URL(
    `/s/player/${playerId}/player_es6.vflset/en_US/base.js`,
    Constants.URLS.YT_BASE,
  );
  const response = await fetch(url, {
    headers: {
      "user-agent": Utils.getRandomUserAgent("desktop"),
    },
  });
  if (!response.ok) {
    throw playerError(
      `youtubei.js player script request failed with HTTP ${response.status}`,
      "HTTP",
      response.status,
    );
  }
  const source = await response.text();
  if (!source) {
    throw playerError("youtubei.js returned an empty player script", "INVALID_RESPONSE");
  }
  return source;
}

function extractSignatureTimestamp(source) {
  const values = new Set(
    [...source.matchAll(/signatureTimestamp\s*:\s*(\d{5,})/g)].map((match) => match[1]),
  );
  if (values.size !== 1) {
    throw playerError("youtubei.js could not extract the player signature timestamp", "DECIPHER");
  }
  const timestamp = Number(values.values().next().value);
  if (!Number.isSafeInteger(timestamp) || timestamp <= 0) {
    throw playerError("youtubei.js returned an invalid player signature timestamp", "DECIPHER");
  }
  return timestamp;
}

function extractPlayerData(source) {
  const functionName = "nsigFunction";
  const analyzer = new JsAnalyzer(source, {
    extractions: [{ friendlyName: functionName, match: JsMatchers.nsigMatcher }],
  });
  const data = new JsExtractor(analyzer).buildScript({
    disallowSideEffectInitializers: true,
  });
  if (!data.exported.includes(functionName)) {
    throw playerError("youtubei.js could not extract the player decipher function", "DECIPHER");
  }
  return data;
}

async function ensurePlayerMetadata(youtube) {
  const existing = youtube.session.player;
  if (Number(existing?.signature_timestamp) > 0) return existing;

  const playerId = await getCurrentPlayerId();
  const cache = new AndroidCache();
  const cached = await Player.fromCache(cache, playerId);
  if (Number(cached?.signature_timestamp) > 0 && cached.data) {
    cached.po_token = youtube.session.po_token;
    youtube.session.player = cached;
    stagedPlayerId = undefined;
    stagedPlayerSource = undefined;
    return cached;
  }
  if (cached) await cache.remove(playerId);

  const source = await downloadPlayerSource(playerId);
  const player = new Player(playerId, extractSignatureTimestamp(source));
  player.po_token = youtube.session.po_token;
  youtube.session.player = player;
  stagedPlayerId = playerId;
  stagedPlayerSource = source;
  return player;
}

async function getPlayer(youtube) {
  const metadata = await ensurePlayerMetadata(youtube);
  if (metadata.data) return metadata;

  const source = stagedPlayerId === metadata.player_id && stagedPlayerSource
    ? stagedPlayerSource
    : await downloadPlayerSource(metadata.player_id);
  try {
    const player = await Player.fromSource(metadata.player_id, {
      cache: new AndroidCache(),
      signature_timestamp: metadata.signature_timestamp,
      data: extractPlayerData(source),
    });
    player.po_token = youtube.session.po_token;
    youtube.session.player = player;
    return player;
  } finally {
    stagedPlayerId = undefined;
    stagedPlayerSource = undefined;
  }
}

function extractExpiry(url, streamingDataExpiry) {
  const parsedExpiry = streamingDataExpiry instanceof Date
    ? streamingDataExpiry.getTime()
    : Number(streamingDataExpiry);
  if (Number.isFinite(parsedExpiry) && parsedExpiry > Date.now()) return parsedExpiry;
  const value = Number(new URL(url).searchParams.get("expire"));
  return Number.isFinite(value) && value > 0 ? value * 1000 : Date.now() + 300000;
}

function thumbnailUrl(basicInfo) {
  const thumbnails = basicInfo?.thumbnail;
  if (!Array.isArray(thumbnails) || thumbnails.length === 0) return undefined;
  return normalizedString(thumbnails[thumbnails.length - 1]?.url);
}

function playbackTrackingUrl(info) {
  return normalizedString(info.page?.[0]?.playback_tracking?.videostats_playback_url);
}

function playbackUserAgent(youtube, client) {
  const clientUserAgent = Constants.CLIENTS[client]?.USER_AGENT ||
    Object.values(Constants.CLIENTS).find((candidate) => candidate.NAME === client)?.USER_AGENT;
  return normalizedString(clientUserAgent) ||
    normalizedString(youtube.session.context?.client?.userAgent);
}

function failureMessage(error, fallback = "youtubei.js resolution failed") {
  if (typeof error === "string") return normalizedString(error) || fallback;
  if (!error || typeof error !== "object") return fallback;
  return normalizedString(error.message) ||
    normalizedString(error.info?.reason) ||
    normalizedString(error.info?.message) ||
    normalizedString(error.info?.error_type) ||
    normalizedString(error.info?.status) ||
    fallback;
}

function structuredFailureKind(error) {
  if (!error || typeof error !== "object") return undefined;
  const candidates = [error.kind, error.info?.error_type, error.info?.status, error.status];
  for (const candidate of candidates) {
    const value = normalizedString(candidate)?.toUpperCase().replace(/[ -]+/g, "_");
    if (!value) continue;
    if (FAILURE_KINDS.has(value)) return value;
    if (
      value === "AGE_CHECK_REQUIRED" ||
      value === "AGE_RESTRICTED" ||
      value === "AGE_VERIFICATION_REQUIRED" ||
      value === "CONTENT_CHECK_REQUIRED" ||
      value === "AUTH_REQUIRED"
    ) return "LOGIN_REQUIRED";
    if (
      value === "UNPLAYABLE" ||
      value === "VIDEO_UNAVAILABLE" ||
      value === "CONTENT_UNAVAILABLE"
    ) return "UNAVAILABLE";
    if (value === "NO_STREAMING_DATA" || value === "FORMAT_NOT_FOUND") return "NO_FORMAT";
    if (value === "SIGNATURE_DECIPHER_FAILED" || value === "NSIG_DECIPHER_FAILED") return "DECIPHER";
    if (value === "FETCH_ERROR" || value === "FETCH_FAILED") return "NETWORK";
  }
  return undefined;
}

function parsedHttpErrorInfo(error) {
  if (typeof error?.info !== "string") return undefined;
  try {
    return JSON.parse(error.info);
  } catch {
    return undefined;
  }
}

function httpStatusOf(error) {
  const candidates = [error?.httpStatus, error?.status, error?.response?.status];
  const info = parsedHttpErrorInfo(error);
  candidates.push(info?.error?.code, info?.code);
  for (const candidate of candidates) {
    const status = Number(candidate);
    if (Number.isInteger(status) && status >= 100 && status <= 599) return status;
  }
  const match = /status code (\d{3})/i.exec(String(error?.message || ""));
  if (!match) return undefined;
  const status = Number(match[1]);
  return status >= 100 && status <= 599 ? status : undefined;
}

function failureKind(error) {
  const structured = structuredFailureKind(error);
  if (structured) return structured;
  if (httpStatusOf(error)) return "HTTP";
  const message = failureMessage(error);
  const normalized = message.toLowerCase();
  if (
    normalized.includes("sign in") ||
    normalized.includes("login required") ||
    normalized.includes("confirm your age") ||
    normalized.includes("age-restricted")
  ) return "LOGIN_REQUIRED";
  if (normalized.includes("unavailable") || normalized.includes("private video")) return "UNAVAILABLE";
  if (normalized.includes("format")) return "NO_FORMAT";
  if (normalized.includes("decipher") || normalized.includes("signature") || normalized.includes("nsig")) return "DECIPHER";
  if (normalized.includes("timed out") || normalized.includes("timeout")) return "TIMEOUT";
  if (normalized.includes("http ")) return "HTTP";
  if (error instanceof TypeError && normalized.includes("network")) return "NETWORK";
  return "INTERNAL";
}

function normalizedFailure(error, fallbackMessage) {
  const failure = {
    kind: failureKind(error),
    message: failureMessage(error, fallbackMessage),
  };
  const httpStatus = httpStatusOf(error);
  return httpStatus ? { ...failure, httpStatus } : failure;
}

function playabilityError(status, reason) {
  const error = new Error(reason || `YouTube playability status: ${status}`);
  const reasonKind = failureKind(error);
  error.kind = reasonKind === "LOGIN_REQUIRED"
    ? reasonKind
    : structuredFailureKind({ status }) || (reasonKind === "INTERNAL" ? "UNAVAILABLE" : reasonKind);
  return error;
}

function catalogMetadataKey(value) {
  return normalizedString(value)
    ?.normalize("NFKD")
    .toLowerCase()
    .replace(/[\p{M}\p{P}\p{S}\s]+/gu, "");
}

function catalogIdentity(info) {
  const basicInfo = info?.basic_info;
  const isAutoGeneratedCatalogEntry = /Auto-generated by YouTube\.\s*$/i.test(
    normalizedString(basicInfo?.short_description) || "",
  );
  if (
    !basicInfo ||
    !isAutoGeneratedCatalogEntry ||
    basicInfo.is_private === true ||
    basicInfo.is_live === true ||
    basicInfo.is_live_content === true
  ) return undefined;

  const title = normalizedString(basicInfo.title);
  const author = normalizedString(basicInfo.author);
  const channelId = normalizedString(basicInfo.channel_id);
  const durationSeconds = Number(basicInfo.duration || 0);
  const titleKey = catalogMetadataKey(title);
  const authorKey = catalogMetadataKey(author);
  const albumNames = [...new Set(
    (Array.isArray(basicInfo.keywords) ? basicInfo.keywords : [])
      .map(normalizedString)
      .filter(Boolean)
      .filter((keyword) => {
        const key = catalogMetadataKey(keyword);
        return key && key !== titleKey && key !== authorKey;
      }),
  )];
  if (!title || !channelId || !titleKey || !Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    return undefined;
  }
  if (albumNames.length === 0) return undefined;
  return {
    title,
    titleKey,
    author,
    channelId,
    durationSeconds,
    albumKeys: new Set(albumNames.map(catalogMetadataKey)),
    query: [title, author, ...albumNames].filter(Boolean).join(" "),
  };
}

function catalogSearchCandidates(search, identity, requestedMediaId) {
  return (search?.contents || [])
    .flatMap((section) => section?.contents || [])
    .filter((candidate) =>
      candidate?.item_type === "song" &&
      normalizedString(candidate.id) !== requestedMediaId &&
      catalogMetadataKey(candidate.title) === identity.titleKey &&
      identity.albumKeys.has(catalogMetadataKey(candidate.album?.name)) &&
      (candidate.artists || []).some(
        (artist) => normalizedString(artist?.channel_id) === identity.channelId,
      ),
    )
    .slice(0, MAX_CATALOG_REPLACEMENT_CANDIDATES);
}

function isSameCatalogRecording(info, identity) {
  const basicInfo = info?.basic_info;
  const durationSeconds = Number(basicInfo?.duration || 0);
  return normalizedString(info?.playability_status?.status) === "OK" &&
    catalogMetadataKey(basicInfo?.title) === identity.titleKey &&
    Number.isFinite(durationSeconds) &&
    Math.abs(durationSeconds - identity.durationSeconds) <= CATALOG_DURATION_TOLERANCE_SECONDS;
}

async function resolveCatalogReplacement(youtube, request, sourceInfo) {
  if (!normalizedString(request.cookie)) return undefined;
  const identity = catalogIdentity(sourceInfo);
  if (!identity) return undefined;
  const catalog = await getCatalogSession(request);
  const search = await catalog.music.search(identity.query, { type: "song" });
  const candidates = catalogSearchCandidates(search, identity, request.mediaId);
  if (candidates.length !== 1) return undefined;

  const candidate = candidates[0];
  const videoPoToken = normalizedString(
    await globalThis.__archiveTuneVideoPoToken(candidate.id),
  );
  if (!videoPoToken) {
    const error = new Error("youtubei.js could not mint a content-bound playback token");
    error.kind = "PO_TOKEN";
    throw error;
  }
  const replacementRequest = {
    ...request,
    mediaId: candidate.id,
    videoPoToken,
  };
  const info = await youtube.getBasicInfo(candidate.id, {
    client: AUTHENTICATED_CLIENT,
    po_token: videoPoToken,
  });
  if (!isSameCatalogRecording(info, identity)) return undefined;
  return resolveWithClient(
    youtube,
    replacementRequest,
    AUTHENTICATED_CLIENT,
    info,
  );
}

function wantsMaximumQuality(request) {
  return request.quality === "HIGHEST" ||
    (request.quality === "AUTO" && !request.networkMetered);
}

function playbackOrigin(client) {
  return client === AUTHENTICATED_MUSIC_CLIENT
    ? "https://music.youtube.com"
    : "https://www.youtube.com";
}

// WEB_REMIX is only worth using for the premium itags WEB_CREATOR cannot serve. A pin to a
// standard itag means the track is already cached at that format, so WEB_CREATOR serves it too.
function shouldTryMusicClient(request) {
  if (request.avoidMusicClient === true) return false;
  if (musicClientRejections >= MUSIC_CLIENT_REJECTION_LIMIT) return false;
  const pinnedItag = Number(request.pinnedItag);
  if (pinnedItag > 0) return PREMIUM_AUDIO_ITAGS.has(pinnedItag);
  return wantsMaximumQuality(request);
}

// googlevideo serves roughly the first megabyte of a stream whose GVS PoToken is missing or not
// accepted, and answers HTTP 403 to every range that reaches past it. A probe of the first bytes
// therefore passes for a stream that playback (which requests megabytes at once) cannot play.
const STREAM_PROBE_DEEP_OFFSET = 1048576;

function streamProbeRange(stream) {
  const contentLength = Number(stream.contentLength || 0);
  if (Number.isSafeInteger(contentLength) && contentLength >= 2) {
    // The last two bytes: past the unauthenticated window whenever the stream is larger than it,
    // and still a valid range when the whole stream fits inside it.
    return `${contentLength - 2}-${contentLength - 1}`;
  }
  return `${STREAM_PROBE_DEEP_OFFSET}-${STREAM_PROBE_DEEP_OFFSET + 1}`;
}

// Requests two bytes beyond the unauthenticated window with the headers playback will use, so a
// refused PoToken is caught here instead of by the player. Only an HTTP rejection counts as a
// failure: a network error says nothing about the client that produced the URL, and the player
// will surface it anyway. HTTP 416 means the stream is shorter than the probed offset, which can
// only happen when its length is unknown, and is not a refusal.
async function isStreamServed(stream) {
  const probeUrl = new URL(stream.url);
  probeUrl.searchParams.set("range", streamProbeRange(stream));
  try {
    const response = await fetch(probeUrl.toString(), { method: "GET", headers: stream.headers });
    return response.ok || response.status === 416;
  } catch {
    return true;
  }
}

async function resolveWithMusicClient(youtube, request) {
  let value;
  try {
    value = await resolveWithClient(youtube, request, AUTHENTICATED_MUSIC_CLIENT);
  } catch {
    return undefined;
  }
  // A standard itag from WEB_REMIX gains nothing over WEB_CREATOR, whose streams are proven.
  if (!PREMIUM_AUDIO_ITAGS.has(value.formatId)) return undefined;
  if (!(await isStreamServed(value))) {
    musicClientRejections += 1;
    return undefined;
  }
  musicClientRejections = 0;
  return value;
}

async function resolveWithClient(youtube, request, client, preparedInfo) {
  const supportsGvsPoToken = client === AUTHENTICATED_CLIENT ||
    client === AUTHENTICATED_MUSIC_CLIENT;
  if (PLAYER_SCRIPT_CLIENTS.has(client) && !preparedInfo) await ensurePlayerMetadata(youtube);
  const info = preparedInfo ||
    await youtube.getBasicInfo(request.mediaId, {
      client,
      po_token: supportsGvsPoToken ? normalizedString(request.videoPoToken) : undefined,
    });
  const status = normalizedString(info.playability_status?.status);
  const reason = normalizedString(info.playability_status?.reason);
  if (status && status !== "OK") {
    const error = playabilityError(status, reason);
    error.videoInfo = info;
    throw error;
  }
  const formats = [
    ...(info.streaming_data?.adaptive_formats || []),
    ...(info.streaming_data?.formats || []),
  ].filter(isEligibleAudioFormat);
  if (formats.length === 0) {
    const error = new Error(reason || "No direct audio format");
    error.kind = "NO_FORMAT";
    throw error;
  }

  const format = selectedFormat(formats, request);
  let player;
  try {
    player = formatNeedsPlayer(format) ? await getPlayer(youtube) : undefined;
  } catch (cause) {
    if (failureKind(cause) !== "INTERNAL") throw cause;
    const error = new Error(failureMessage(cause, "youtubei.js could not prepare URL deciphering"));
    error.kind = "DECIPHER";
    throw error;
  }
  let url;
  try {
    url = await format.decipher(player);
  } catch (cause) {
    const error = new Error(failureMessage(cause, "youtubei.js could not decipher the audio URL"));
    error.kind = "DECIPHER";
    throw error;
  }
  const parsedUrl = applyGvsPoToken(new URL(url), {
    supportsGvsPoToken,
    videoPoToken: request.videoPoToken,
    sessionPoToken: request.sessionPoToken,
  });
  if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
    const error = new Error("youtubei.js returned an unsupported audio URL");
    error.kind = "DECIPHER";
    throw error;
  }
  const mime = String(format.mime_type || "audio/webm");
  const mimeType = mime.split(";", 1)[0];
  const codecs = /codecs="([^"]+)"/.exec(mime)?.[1] || "";
  const basicInfo = info.basic_info || {};
  const origin = playbackOrigin(client);
  const headers = {
    Accept: "*/*",
    Origin: origin,
    Referer: `${origin}/`,
  };
  const userAgent = playbackUserAgent(youtube, client);
  if (userAgent) headers["User-Agent"] = userAgent;
  const audioConfig = info.player_config?.audio_config;
  return {
    url: parsedUrl.toString(),
    headers,
    formatId: Number(format.itag),
    mimeType,
    codecs,
    bitrate: bitrateOf(format),
    sampleRate: sampleRateOf(format) || null,
    contentLength: Number(format.content_length || 0),
    expiresAtMs: extractExpiry(parsedUrl, info.streaming_data?.expires),
    runtimeVersion: RUNTIME_VERSION,
    title: normalizedString(basicInfo.title),
    durationSeconds: Number(basicInfo.duration || 0) || null,
    thumbnailUrl: thumbnailUrl(basicInfo),
    loudnessDb: Number.isFinite(format.loudness_db)
      ? format.loudness_db
      : Number.isFinite(audioConfig?.loudness_db) ? audioConfig.loudness_db : null,
    perceptualLoudnessDb: Number.isFinite(audioConfig?.perceptual_loudness_db)
      ? audioConfig.perceptual_loudness_db
      : null,
    playbackTrackingUrl: playbackTrackingUrl(info),
  };
}

function fallbackClientsFor(request, primaryClient, authenticated) {
  const clients = [];
  // The music client serves music videos to logged-in listeners even when WEB_CREATOR does not.
  if (authenticated && request.avoidMusicClient !== true) clients.push(AUTHENTICATED_MUSIC_CLIENT);
  for (const client of ANONYMOUS_FALLBACK_CLIENTS) {
    if (client !== primaryClient) clients.push(client);
  }
  return clients;
}

function isInterruption(error) {
  return failureMessage(error, "").toLowerCase() === "interrupted";
}

// Called when the primary client could not resolve the video. A catalog replacement is tried first
// for auto-generated tracks; then every fallback client in turn. If none of them yields a stream that
// googlevideo serves, the primary failure is rethrown with the outcome of each client appended, so
// the archived playback error shows what was attempted.
async function recoverWithOtherClients(youtube, request, primaryClient, authenticated, error) {
  const kind = failureKind(error);
  if (kind === "UNAVAILABLE" && error.videoInfo) {
    const replacement = await resolveCatalogReplacement(youtube, request, error.videoInfo);
    if (replacement) return replacement;
  }
  if (!CLIENT_FALLBACK_FAILURE_KINDS.has(kind)) throw error;
  // The app retries a refused stream with a fresh PO token after this chain already ran once. The
  // fallback clients carry no PO token, so a fresh one cannot change their outcome: only the
  // primary is retried, and its failure is returned as is.
  if (request.skipFallbackClients === true) {
    error.kind = kind;
    throw error;
  }

  const attempts = [`${primaryClient} ${kind}`];
  for (const client of fallbackClientsFor(request, primaryClient, authenticated)) {
    try {
      const target = authenticated && client !== AUTHENTICATED_MUSIC_CLIENT
        ? await getAnonymousSession(request)
        : youtube;
      const value = await resolveWithClient(target, request, client);
      if (await isStreamServed(value)) return value;
      attempts.push(`${client} stream rejected`);
    } catch (fallbackError) {
      if (isInterruption(fallbackError)) throw fallbackError;
      attempts.push(`${client} ${failureKind(fallbackError)}`);
    }
  }
  // Pin the kind before changing the message: the message heuristics must not reclassify it.
  error.kind = kind;
  error.message = `${failureMessage(error)} (clients tried: ${attempts.join(", ")})`;
  throw error;
}

// WEB_CREATOR URLs carry a GVS PoToken and a deciphered `n` parameter, and googlevideo refuses the
// stream (HTTP 403) when either is not accepted even though the player request succeeded; a refused
// PoToken only shows past the first megabyte, which is where the probe reads. Without a probe that
// URL reached the player, failed, and was resolved to the same refused stream on retry.
// Logged-out primaries are only probed when the app asks for it, so ordinary logged-out playback
// does not pay for an extra request.
function shouldProbePrimaryStream(request, authenticated) {
  return authenticated || request.probePrimaryStream === true;
}

// Called when googlevideo refused the primary client's stream: every fallback client is tried in
// turn, as for a primary that could not resolve the video at all. If none is served, the failure is
// reported as the HTTP 403 it is, with the clients tried appended.
async function recoverFromRejectedStream(youtube, request, client, authenticated) {
  const rejected = new Error(`googlevideo rejected the ${client} stream`);
  rejected.kind = "STREAM_REJECTED";
  try {
    return await recoverWithOtherClients(youtube, request, client, authenticated, rejected);
  } catch (error) {
    if (error === rejected) {
      error.kind = "HTTP";
      error.httpStatus = 403;
    }
    throw error;
  }
}

function parseRequest(requestJson) {
  const request = JSON.parse(requestJson);
  if (!/^[A-Za-z0-9_-]{6,32}$/.test(String(request.mediaId || ""))) {
    const error = new Error("Invalid YouTube media ID");
    error.kind = "INVALID_RESPONSE";
    throw error;
  }
  return request;
}

async function prepare(requestJson) {
  try {
    await getSession(parseRequest(requestJson));
    return JSON.stringify({ ok: true });
  } catch (error) {
    return JSON.stringify({ ok: false, error: normalizedFailure(error) });
  }
}

async function resolvePrepared(requestJson) {
  try {
    const request = parseRequest(requestJson);
    const identity = createSessionIdentity(request);
    if (!session || identity !== sessionIdentity) {
      const error = new Error("youtubei.js session was not prepared");
      error.kind = "INTERNAL";
      throw error;
    }
    const authenticated = Boolean(normalizedString(request.cookie));
    const client = authenticated ? AUTHENTICATED_CLIENT : ANONYMOUS_CLIENT;
    let value;
    // Resolve through WEB_REMIX first when the premium audio itags can matter: a logged-in
    // listener asking for maximum quality, or a stream previously pinned to a premium itag that
    // WEB_CREATOR can never serve again. The result is kept only when it is a premium itag that
    // googlevideo actually serves; anything else falls back to the standard client below.
    if (authenticated && shouldTryMusicClient(request)) {
      value = await resolveWithMusicClient(session, request);
    }
    let primaryStreamRejected = false;
    if (!value) {
      let primaryFailure;
      try {
        value = await resolveWithClient(session, request, client);
      } catch (error) {
        primaryFailure = error;
      }
      if (primaryFailure) {
        value = await recoverWithOtherClients(session, request, client, authenticated, primaryFailure);
      } else if (shouldProbePrimaryStream(request, authenticated) && !(await isStreamServed(value))) {
        primaryStreamRejected = true;
        value = await recoverFromRejectedStream(session, request, client, authenticated);
      }
    }
    // Lets the app steer later resolutions away from a client whose streams are being refused.
    if (primaryStreamRejected) value = { ...value, primaryStreamRejected: true };
    return JSON.stringify({ ok: true, value });
  } catch (error) {
    return JSON.stringify({
      ok: false,
      error: normalizedFailure(error),
    });
  } finally {
    stagedPlayerId = undefined;
    stagedPlayerSource = undefined;
  }
}

globalThis.ArchiveTuneYoutubei = Object.freeze({
  version: RUNTIME_VERSION,
  prepare,
  resolvePrepared,
  reset() {
    session = undefined;
    sessionIdentity = undefined;
    catalogSession = undefined;
    catalogSessionIdentity = undefined;
    anonymousSession = undefined;
    anonymousSessionIdentity = undefined;
    stagedPlayerId = undefined;
    stagedPlayerSource = undefined;
    musicClientRejections = 0;
  },
});
