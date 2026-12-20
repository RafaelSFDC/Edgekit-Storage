import type { Bindings, WebhookQueueMessage } from '../env';
import { deliverWebhook, doesWebhookMatch, type WebhookRecord } from './webhook-dispatcher';

/** Exponential backoff: 60s, 120s, 240s, 480s, capped at 1h. */
function retryDelaySeconds(attempts: number): number {
  return Math.min(60 * 2 ** Math.max(0, attempts - 1), 3600);
}

/**
 * Cloudflare Queue consumer for webhook deliveries.
 * Each message is one (event x webhook) delivery; failures are retried with
 * exponential backoff until wrangler's max_retries sends them to the DLQ.
 */
export async function processWebhookQueue(
  batch: MessageBatch<WebhookQueueMessage>,
  env: Bindings
): Promise<void> {
  const db = env.DB;
  if (!db) {
    batch.retryAll({ delaySeconds: 60 });
    return;
  }

  // Deliver messages concurrently: a batch of 10 slow endpoints must not
  // serialize into tens of seconds and risk an invocation timeout.
  await Promise.all(
    batch.messages.map(async (message) => {
      const payload = message.body;

      try {
        const webhook = await db.prepare(`SELECT * FROM webhooks WHERE id = ?`)
          .bind(payload.webhookId)
          .first<WebhookRecord>();

        const targetKey =
          typeof payload.payloadData?.key === 'string' ? payload.payloadData.key : undefined;

        // Re-check subscription: it may have been edited after enqueueing.
        if (!webhook || !webhook.is_active || !doesWebhookMatch(webhook, payload.eventType, targetKey)) {
          message.ack();
          return;
        }

        const delivery = await deliverWebhook({
          db,
          webhook,
          eventId: payload.eventId,
          eventType: payload.eventType,
          payloadData: payload.payloadData,
          attempt: message.attempts,
        });

        if (delivery.success === 1) {
          message.ack();
        } else {
          message.retry({ delaySeconds: retryDelaySeconds(message.attempts) });
        }
      } catch (err) {
        console.error('[Webhook Queue] Delivery failed:', err);
        message.retry({ delaySeconds: retryDelaySeconds(message.attempts) });
      }
    })
  );
}
