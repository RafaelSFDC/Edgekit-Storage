/** Message body for asynchronous webhook delivery through Cloudflare Queues. */
export interface WebhookQueueMessage {
  webhookId: string;
  eventId: string;
  eventType: string;
  payloadData: Record<string, unknown>;
}

export interface Bindings {
  /**
   * Cloudflare R2 Bucket binding
   */
  BUCKET: R2Bucket;

  /**
   * Cloudflare D1 Database binding for Webhooks and event metadata
   */
  DB?: D1Database;

  /**
   * Secret API Key required for upload, delete, and list operations
   */
  API_KEY: string;

  /**
   * Direct public URL of your R2 bucket.
   * e.g. "https://media.yourdomain.com" or "https://pub-xxxxxx.r2.dev"
   * If left blank, falls back to the Worker URL ("/f/:key").
   */
  PUBLIC_URL?: string;

  /**
   * Comma-separated list of allowed MIME types or wildcards.
   * e.g. "image/*,application/pdf" or "*" for any type.
   */
  ALLOWED_MIME_TYPES?: string;

  /**
   * Maximum allowed file upload size in Megabytes. Defaults to 25 MB.
   */
  MAX_FILE_SIZE_MB?: string;
  /** Maximum size of a single multipart part in MB (default 100). */
  MAX_PART_SIZE_MB?: string;

  /**
   * Whether to enable public file streaming via Worker route /f/:key as a fallback.
   * Defaults to "true".
   */
  ENABLE_WORKER_FALLBACK_STREAM?: string;

  /**
   * Static assets fetcher for serving the React Dashboard
   */
  ASSETS?: Fetcher;

  /**
   * Optional Cloudflare Queue for asynchronous webhook delivery with retries
   * and a dead-letter queue. When absent, deliveries run inline via waitUntil.
   */
  WEBHOOK_QUEUE?: Queue<WebhookQueueMessage>;

  /**
   * Comma-separated list of allowed origins for CORS.
   * e.g. "https://app.yourdomain.com,http://localhost:3000"
   * If not set or empty, allows request origin while validating security.
   */
  ALLOWED_ORIGINS?: string;
}

export type AppContext = {
  Bindings: Bindings;
  Variables: {
    requestId: string;
  };
};
