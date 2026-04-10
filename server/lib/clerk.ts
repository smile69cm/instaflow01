import { clerkMiddleware, requireAuth } from "@clerk/express";
import type { Request, Response, NextFunction } from "express";

const clerkSecretKey = process.env.CLERK_SECRET_KEY;
const clerkPublishableKey = process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY;
const isProduction = process.env.NODE_ENV === "production";

if (!clerkSecretKey) {
  if (isProduction) {
    throw new Error("CLERK_SECRET_KEY must be set in production");
  } else {
    console.warn("WARNING: CLERK_SECRET_KEY is not set. Authentication will not work.");
  }
}

if (!clerkPublishableKey) {
  if (isProduction) {
    throw new Error("NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY must be set in production");
  } else {
    console.warn("WARNING: NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY is not set. Authentication will not work.");
  }
}

// In development without keys, provide a no-op middleware so the server still starts
function noopMiddleware(req: Request, res: Response, next: NextFunction) {
  next();
}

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
    : noopMiddleware;
