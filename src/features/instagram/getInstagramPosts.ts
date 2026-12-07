import type {
  InstagramFeedPost,
  InstagramMediaType,
  InstagramSourcePost,
} from "./types";

const FALLBACK_ALT = "Publicación de ALC Studio Home en Instagram";
const REQUEST_TIMEOUT_MS = 4500;

function isInstagramMediaType(value: unknown): value is InstagramMediaType {
  return value === "IMAGE" || value === "VIDEO" || value === "CAROUSEL_ALBUM";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isInstagramSourcePost(value: unknown): value is InstagramSourcePost {
  if (!isRecord(value) || !isRecord(value.sizes) || !isRecord(value.sizes.medium)) {
    return false;
  }

  return (
    ((typeof value.id === "string" && value.id.trim().length > 0) ||
      (typeof value.id === "number" && Number.isFinite(value.id))) &&
    (value.caption === undefined || value.caption === null || typeof value.caption === "string") &&
    (value.prunedCaption === undefined ||
      value.prunedCaption === null ||
      typeof value.prunedCaption === "string") &&
    typeof value.permalink === "string" &&
    value.permalink.trim().length > 0 &&
    (value.visibility === undefined ||
      value.visibility === null ||
      typeof value.visibility === "string") &&
    isInstagramMediaType(value.mediaType) &&
    typeof value.sizes.medium.mediaUrl === "string" &&
    value.sizes.medium.mediaUrl.trim().length > 0
  );
}

function getAlt(post: InstagramSourcePost): string {
  const caption = post.prunedCaption?.trim() || post.caption?.trim();
  const firstLine = caption?.split(/\r?\n/, 1)[0];
  const cleaned = firstLine
    ?.replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/\s+/g, " ")
    .trim();

  if (!cleaned) return FALLBACK_ALT;
  return cleaned.length > 100 ? `${cleaned.slice(0, 97).trimEnd()}...` : cleaned;
}

function decodeHtmlUrl(raw: string): string | null {
  const decoded = raw.replace(/&amp;/g, "&").trim();
  try {
    const parsed = new URL(decoded);
    return parsed.protocol === "https:" ? parsed.toString() : null;
  } catch {
    return null;
  }
}

async function checkImageUrl(url: string): Promise<"ok" | "http-error" | "network-error"> {
  try {
    const response = await fetch(url, {
      method: "HEAD",
      next: { revalidate: 3600 },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    return response.ok ? "ok" : "http-error";
  } catch {
    return "network-error";
  }
}

async function fetchEmbedThumbnail(permalink: string): Promise<string | null> {
  const normalized = permalink.replace(/\/+$/, "");
  const embedUrl = `${normalized}/embed/`;

  try {
    const response = await fetch(embedUrl, {
      next: { revalidate: 3600 },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: {
        Accept: "text/html",
        "User-Agent": "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
      },
    });
    if (!response.ok) return null;

    const html = await response.text();
    const imgTag =
      html.match(/<img\b[^>]*\bEmbeddedMediaImage\b[^>]*>/i)?.[0] ??
      html.match(/class=["']EmbeddedMedia["'][\s\S]*?(<img\b[^>]*>)/i)?.[1];
    if (!imgTag) return null;

    const srcMatch = imgTag.match(/\bsrc=["']([^"']+)["']/i)?.[1];
    return srcMatch ? decodeHtmlUrl(srcMatch) : null;
  } catch {
    return null;
  }
}

async function resolvePostImageUrl(beholdUrl: string, permalink: string): Promise<string | null> {
  const status = await checkImageUrl(beholdUrl);
  if (status === "ok") return beholdUrl;

  // Behold CDN returns 502 for older posts once its cached Instagram URL expires;
  // fall back to the fresh thumbnail served in Instagram's public embed HTML.
  const embedThumbnail = await fetchEmbedThumbnail(permalink);
  if (embedThumbnail) return embedThumbnail;

  return status === "network-error" ? beholdUrl : null;
}

export async function getInstagramPosts(): Promise<InstagramFeedPost[]> {
  const feedUrl = process.env.BEHOLD_FEED_URL;
  if (!feedUrl) return [];

  try {
    const response = await fetch(feedUrl, {
      next: { revalidate: 3600 },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) return [];

    const data: unknown = await response.json();
    if (!isRecord(data) || !Array.isArray(data.posts)) return [];

    const sourcePosts = data.posts
      .filter(isInstagramSourcePost)
      .filter((post) => post.visibility !== "hidden")
      .slice(0, 6);

    const resolved = await Promise.all(
      sourcePosts.map(async (post): Promise<InstagramFeedPost | null> => {
        const permalink = post.permalink.trim();
        const imageUrl = await resolvePostImageUrl(post.sizes.medium.mediaUrl.trim(), permalink);
        if (!imageUrl) return null;

        return {
          id: String(post.id).trim(),
          imageUrl,
          alt: getAlt(post),
          permalink,
          mediaType: post.mediaType,
        };
      }),
    );

    return resolved.filter((post): post is InstagramFeedPost => post !== null);
  } catch {
    return [];
  }
}
