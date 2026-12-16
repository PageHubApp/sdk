import { PageHubError } from "../errors";
import { sdkLog } from "../logger";

/** The upload service failed, not the file: shown instead of the vendor's text or a status code. */
export const UPLOAD_DOWN_MESSAGE = "Uploads aren't working right now. Your file is fine. Try again in a few minutes.";

export type MediaUploadErrorCode =
  | "too_large"
  | "bad_mime"
  | "quota"
  | "cf_rejected"
  | "auth"
  | "rate_limited"
  | "network"
  | "unknown";

/**
 * Map the lowercase MediaUploadErrorCode → canonical SCREAMING_SNAKE_CASE
 * `code` exposed via `PageHubError.code`. The original lowercase value is
 * preserved on the instance as `code` (typed as MediaUploadErrorCode) for
 * existing consumers; new consumers can rely on `e instanceof PageHubError`
 * and `e.code`.
 */
const MEDIA_CODE_MAP: Record<MediaUploadErrorCode, string> = {
  too_large: "MEDIA_TOO_LARGE",
  bad_mime: "MEDIA_BAD_MIME",
  quota: "MEDIA_QUOTA",
  cf_rejected: "MEDIA_CF_REJECTED",
  auth: "MEDIA_AUTH",
  rate_limited: "MEDIA_RATE_LIMITED",
  network: "MEDIA_NETWORK",
  unknown: "MEDIA_UNKNOWN",
};

export class MediaUploadError extends PageHubError {
  // Narrow the base `code` field to the lowercase domain union so consumers
  // destructuring `{ code }` get the typed media-specific values. The
  // SCREAMING_SNAKE_CASE PageHubError code is still assigned via super().
  declare readonly code: MediaUploadErrorCode;
  status?: number;

  constructor(code: MediaUploadErrorCode, message: string, status?: number) {
    super({ code: MEDIA_CODE_MAP[code] ?? "MEDIA_UNKNOWN", message });
    this.name = "MediaUploadError";
    (this as { code: MediaUploadErrorCode }).code = code;
    this.status = status;
  }
}

/**
 * Map a signed-URL-issuer non-OK response into a MediaUploadError. Building
 * block for {@link MediaUploadHandler} implementations whose backend returns
 * `{ error, code, status }` (with or without the structured code). Falls
 * back sensibly on missing fields (older deploy, proxy error page, etc).
 */
export async function parseApiMediaGetError(res: Response): Promise<MediaUploadError> {
  const status = res.status;
  let body: { error?: string; code?: MediaUploadErrorCode } = {};
  try {
    body = await res.json();
  } catch {
    /* non-JSON response */
  }

  // A 5xx body is about our storage setup, so it stays out of the message.
  const message = status < 500 && body.error ? body.error : UPLOAD_DOWN_MESSAGE;

  if (body.code) {
    return new MediaUploadError(body.code, message, status);
  }
  if (status === 401 || status === 403) return new MediaUploadError("auth", message, status);
  if (status === 413) return new MediaUploadError("too_large", message, status);
  if (status === 415) return new MediaUploadError("bad_mime", message, status);
  if (status === 429) return new MediaUploadError("rate_limited", message, status);
  return new MediaUploadError("unknown", message, status);
}

/**
 * Map a Cloudflare direct_upload non-OK response into a MediaUploadError.
 * Cloudflare returns `{ errors: [{ message }], success: false }` for most
 * failures; 415 is AVIF-rejection territory.
 */
export async function parseCloudflareError(res: Response): Promise<MediaUploadError> {
  const status = res.status;
  let cfMessage = "";
  try {
    const body = await res.json();
    if (Array.isArray(body?.errors) && body.errors[0]?.message) {
      cfMessage = body.errors[0].message;
    } else if (body?.message) {
      cfMessage = body.message;
    }
  } catch {
    /* non-JSON response */
  }
  sdkLog.error("[media upload] CDN refused the file:", status, cfMessage);
  const message =
    status === 415
      ? "That image type can't be used. Save it as a JPG or PNG and try again."
      : status === 413
        ? "That file is too big. Make it smaller and try again."
        : status < 500
          ? "That file couldn't be uploaded. Try saving it again as a JPG or PNG."
          : UPLOAD_DOWN_MESSAGE;

  if (status === 415) return new MediaUploadError("bad_mime", message, status);
  if (status === 413) return new MediaUploadError("too_large", message, status);
  return new MediaUploadError("cf_rejected", message, status);
}
