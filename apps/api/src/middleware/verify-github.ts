/**
 * API Middleware
 *
 * Authentication, request validation, error handling,
 * and logging middleware.
 */

import crypto from "crypto";
import { Request, Response, NextFunction } from "express";
import { config } from "../config";

export interface RawBodyRequest extends Request {
    rawBody?: Buffer;
}

export function verifyGitHubWebHook(req: RawBodyRequest, res: Response, next: NextFunction) {
    const webhookSecret = process.env.GITHUB_APP_WEBHOOK_SECRET || config.github.webhookSecret;

    if (!webhookSecret) {
        if (process.env.NODE_ENV === "production") {
            return res.status(500).json({ error: "GitHub webhook secret is not configured" });
        }
        return next();
    }

    const signature = req.header("x-hub-signature-256");
    if (!signature || !signature.startsWith("sha256=")) {
        return res.status(401).json({ error: "Missing or malformed webhook signature" });
    }

    if (!req.rawBody) {
        return res.status(401).json({ error: "Missing raw request body for signature verification" });
    }

    const hmac = crypto.createHmac("sha256", webhookSecret);
    const calculatedSignature = `sha256=${hmac.update(req.rawBody).digest("hex")}`;

    const sigBuf = Buffer.from(signature, "utf8");
    const calcBuf = Buffer.from(calculatedSignature, "utf8");
    if (sigBuf.length !== calcBuf.length) {
        return res.status(401).json({ error: "Invalid GitHub webhook signature" });
    }
    const isVerified = crypto.timingSafeEqual(sigBuf, calcBuf);
    if (!isVerified) {
        return res.status(401).json({ error: "Invalid GitHub webhook signature" });
    }

    next();
}