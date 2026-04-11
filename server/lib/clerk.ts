import { clerkMiddleware, requireAuth } from "@clerk/express";
import type { Request, Response, NextFunction } from "express";

const clerkSecretKey = process.env.CLERK_SECRET_KEY;
const clerkPublishableKey = process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY;

if (!clerkSecretKey) {
  console.error("ERROR: CLERK_SECRET_KEY is not set. Authentication will not work. Set this in your environment variables.");
}

if (!clerkPublishableKey) {
  console.error("ERROR: NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY is not set. Authentication will not work. Set this in your environment variables.");
}

function noopMiddleware(req: Request, res: Response, next: NextFunction) {
  next();
}

function unavailableMiddleware(req: Request, res: Response, next: NextFunction) {
  res.status(503).json({ message: "Authentication not configured. Set CLERK_SECRET_KEY and NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY." });
}

export const clerkConfigured = !!(clerkSecretKey && clerkPublishableKey);

export const clerk =
  clerkSecretKey && clerkPublishableKey
    ? clerkMiddleware({
        secretKey: clerkSecretKey,
        publishableKey: clerkPublishableKey,
      })
    : noopMiddleware;

export const protectedRoute =
  clerkSecretKey && clerkPublishableKey
    ? requireAuth()
    : unavailableMiddleware;
