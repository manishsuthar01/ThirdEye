import { Request, Response } from "express";
import { WebhookAdapter } from "./adapters/adapater.interface";
import { queueManager } from "../../lib/queue";

export const createWebhookHandler = (adapter: WebhookAdapter) => {
    return async (req: Request, res: Response) => {
        try {
            const eventType = req.headers["x-github-event"] || "webhook";
            const deliveryId = (req.headers["x-github-delivery"] as string)?.slice(0, 8) || "unknown";

            const normalized = adapter.normalize(req);
            if (!normalized) {
                console.log(`[API] Webhook ${eventType} (${deliveryId}) — IGNORED`);
                return res.status(200).json({ received: true, ignored: true });
            }

            const routingKey = adapter.getRoutingKey(req);
            const published = await queueManager.publishEvent(routingKey, normalized);

            if (!published) {
                console.error(`[API] Failed to publish event (${deliveryId}) to queue`);
                return res.status(500).json({ error: "Failed to enqueue webhook event" });
            }

            console.log(`[API] Enqueued ${routingKey} [Delivery: ${deliveryId}] -> 202 Accepted`);

            return res.status(202).json({
                received: true,
                status: "queued",
                eventId: normalized.triggerId,
            });
        } catch (error) {
            console.error("[WebhookController] Webhook Error:", error);
            return res.status(500).json({ error: "Internal Server Error" });
        }
    };
};
