import type { Express } from "express";
import { createServer, type Server } from "http";
import crypto from "crypto";
import { storage } from "./storage";
import { clerk, protectedRoute } from "./lib/clerk";
import { generateContent, generateAutoReply } from "./lib/openai";
import { exchangeCodeForToken, getInstagramUserInfo, getLongLivedToken, refreshLongLivedToken, getInstagramCallbackUrl, getUserMedia, sendPrivateReply, getCommentDetails, getFacebookCallbackUrl, exchangeFacebookCodeForToken, getFacebookLongLivedToken, getFacebookPages, getInstagramBusinessAccount, replyToComment, sendDirectMessage, sendDirectMessageWithButtons, lookupInstagramUserId, type DMLink } from "./lib/instagram";

function getStateSecret(): string {
  const secret = process.env.INSTAGRAM_CLIENT_SECRET || process.env.CLERK_SECRET_KEY;
  if (!secret) throw new Error("No signing secret available — set INSTAGRAM_CLIENT_SECRET or CLERK_SECRET_KEY");
  return secret;
}

function generateOAuthState(userId: string): string {
  const ts = Date.now().toString();
  const data = `${userId}.${ts}`;
  const hmac = crypto.createHmac("sha256", getStateSecret()).update(data).digest("hex");
  return Buffer.from(JSON.stringify({ userId, ts, hmac })).toString("base64url");
}

function verifyOAuthState(state: string): string | null {
  try {
    const { userId, ts, hmac } = JSON.parse(Buffer.from(state, "base64url").toString());
    const data = `${userId}.${ts}`;
    const expectedHmac = crypto.createHmac("sha256", getStateSecret()).update(data).digest("hex");
    if (hmac.length !== expectedHmac.length) return null;
    if (!crypto.timingSafeEqual(Buffer.from(hmac, "hex"), Buffer.from(expectedHmac, "hex"))) return null;
    if (Date.now() - parseInt(ts) > 15 * 60 * 1000) return null;
    return userId;
  } catch {
    return null;
  }
}

function replaceTemplateVariables(template: string, variables: Record<string, string>): string {
  let result = template;
  for (const [key, value] of Object.entries(variables)) {
    result = result.replace(new RegExp(`\\{${key}\\}`, 'gi'), value || '');
  }
  return result;
}

function formatLinksAsButtons(links: Array<{ label?: string; url: string; isButton?: boolean }>): string {
  if (!links || links.length === 0) return '';
  
  let formatted = '\n\n';
  for (const link of links) {
    if (link.label) {
      formatted += `🔗 ${link.label}\n👉 ${link.url}\n\n`;
    } else {
      formatted += `👉 ${link.url}\n\n`;
    }
  }
  return formatted.trim();
}

function isWithinSchedule(config: any): boolean {
  if (!config?.scheduleEnabled) return true;
  
  const now = new Date();
  const currentDay = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][now.getDay()];
  
  if (config.scheduleDays && config.scheduleDays.length > 0) {
    const normalizedDays = config.scheduleDays.map((d: string) => d.charAt(0).toUpperCase() + d.slice(1).toLowerCase());
    if (!normalizedDays.includes(currentDay)) {
      return false;
    }
  }
  
  if (config.scheduleStartTime && config.scheduleEndTime) {
    const currentTime = now.getHours() * 100 + now.getMinutes();
    const [startH, startM] = config.scheduleStartTime.split(':').map(Number);
    const [endH, endM] = config.scheduleEndTime.split(':').map(Number);
    const startTime = startH * 100 + (startM || 0);
    const endTime = endH * 100 + (endM || 0);
    
    if (startTime <= endTime) {
      // Normal daytime range (e.g., 9:00 to 17:00)
      if (currentTime < startTime || currentTime > endTime) {
        return false;
      }
    } else {
      // Overnight range (e.g., 22:00 to 06:00)
      // Current time must be >= start OR <= end
      if (currentTime < startTime && currentTime > endTime) {
        return false;
      }
    }
  }
  
  return true;
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// In-memory cache to prevent duplicate webhook processing
const webhookProcessingCache = new Map<string, number>();
const WEBHOOK_CACHE_TTL = 60000; // 1 minute

function isWebhookDuplicate(key: string): boolean {
  const now = Date.now();
  const lastProcessed = webhookProcessingCache.get(key);
  
  // Clean up old entries periodically
  if (webhookProcessingCache.size > 1000) {
    const entries = Array.from(webhookProcessingCache.entries());
    for (const [k, v] of entries) {
      if (now - v > WEBHOOK_CACHE_TTL) {
        webhookProcessingCache.delete(k);
      }
    }
  }
  
  if (lastProcessed && now - lastProcessed < WEBHOOK_CACHE_TTL) {
    return true; // Duplicate
  }
  
  webhookProcessingCache.set(key, now);
  return false;
}

import { insertAutomationSchema, insertGeneratedContentSchema, insertActivityLogSchema } from "@shared/schema";
import { z } from "zod";
import "./types";

export async function registerRoutes(
  httpServer: Server,
  app: Express
): Promise<Server> {
  
  // Health check endpoints - MUST be before Clerk middleware to avoid auth issues
  // These handle both GET and HEAD requests for UptimeRobot and similar monitoring services
  app.route("/api/health")
    .get((_req, res) => {
      res.json({ status: "ok", timestamp: new Date().toISOString() });
    })
    .head((_req, res) => {
      res.status(200).end();
    });

  // Configuration endpoint — returns deployment URLs needed for Meta App setup
  app.get("/api/config/urls", (req, res) => {
    const host = process.env.NEXT_PUBLIC_HOST_URL || (() => {
      const h = req.get("host") || "localhost:5000";
      const secure = req.protocol === "https" || h.includes(".replit.dev") || h.includes(".replit.app") || h.includes(".vercel.app");
      return `${secure ? "https" : "http"}://${h}`;
    })();
    res.json({
      webhookUrl: `${host}/api/webhooks/instagram`,
      instagramOAuthCallback: `${host}/api/instagram/oauth/callback`,
      facebookOAuthCallback: `${host}/api/facebook/oauth/callback`,
      webhookVerifyToken: process.env.INSTAGRAM_WEBHOOK_VERIFY_TOKEN ? "✓ set" : "⚠ not set – add INSTAGRAM_WEBHOOK_VERIFY_TOKEN secret",
    });
  });

  // Root-level health endpoint for UptimeRobot monitoring
  app.route("/health")
    .get((_req, res) => {
      res.json({ status: "ok", timestamp: new Date().toISOString() });
    })
    .head((_req, res) => {
      res.status(200).end();
    });

  // Simple ping endpoint
  app.all("/ping", (_req, res) => {
    if (_req.method === "HEAD") {
      res.status(200).end();
    } else {
      res.send("pong");
    }
  });

  // ========================================
  // INSTAGRAM WEBHOOK ROUTES (must be BEFORE Clerk middleware)
  // Meta sends unauthenticated requests — Clerk must not intercept these
  // ========================================

  // Webhook verification (GET) — called by Meta to verify the endpoint
  app.get("/api/webhooks/instagram", (req, res) => {
    const mode = req.query["hub.mode"];
    const token = req.query["hub.verify_token"];
    const challenge = req.query["hub.challenge"];

    const expectedToken = process.env.INSTAGRAM_WEBHOOK_VERIFY_TOKEN;

    console.log("[Webhook] Verification attempt:", {
      mode,
      tokenReceived: token,
      expectedToken: expectedToken ? `${String(expectedToken).slice(0, 4)}...` : "NOT SET",
      match: token === expectedToken,
    });

    if (mode === "subscribe" && token === expectedToken) {
      console.log("[Webhook] Verified successfully — responding with challenge");
      res.status(200).send(challenge);
    } else {
      console.warn("[Webhook] Verification FAILED — returning 403");
      res.sendStatus(403);
    }
  });

  // Apply Clerk middleware globally (after webhook routes)
  app.use(clerk);

  // ========================================
  // USER ROUTES
  // ========================================
  
  // Get or create current user
  app.get("/api/user", protectedRoute, async (req, res) => {
    try {
      const auth = req.auth();
      const clerkId = auth.userId;
      if (!clerkId) {
        return res.status(401).json({ message: "Unauthorized" });
      }

      let user = await storage.getUserByClerkId(clerkId);
      
      if (!user) {
        // Create new user from Clerk data
        const clerkUser = await fetch(`https://api.clerk.com/v1/users/${clerkId}`, {
          headers: {
            Authorization: `Bearer ${process.env.CLERK_SECRET_KEY}`
          }
        }).then(r => r.json());

        user = await storage.createUser({
          clerkId,
          email: clerkUser.email_addresses?.[0]?.email_address || `user-${clerkId}@instaflow.local`
        });
      }

      res.json(user);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // ========================================
  // INSTAGRAM OAUTH ROUTES
  // ========================================

  // Get connected Instagram accounts
  app.get("/api/instagram/accounts", protectedRoute, async (req, res) => {
    try {
      const auth = req.auth();
      const clerkId = auth.userId;
      const user = await storage.getUserByClerkId(clerkId!);
      
      if (!user) {
        return res.status(404).json({ message: "User not found" });
      }

      const accounts = await storage.getInstagramAccountsByUserId(user.id);
      res.json(accounts);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Get Instagram account media (posts/reels)
  app.get("/api/instagram/accounts/:accountId/media", protectedRoute, async (req, res) => {
    try {
      const auth = req.auth();
      const clerkId = auth.userId;
      const user = await storage.getUserByClerkId(clerkId!);
      
      if (!user) {
        return res.status(404).json({ message: "User not found" });
      }

      const accounts = await storage.getInstagramAccountsByUserId(user.id);
      const account = accounts.find(a => a.id === req.params.accountId);
      
      if (!account) {
        return res.status(404).json({ message: "Instagram account not found" });
      }

      const media = await getUserMedia(account.accessToken, account.instagramUserId);
      res.json(media);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Delete/disconnect Instagram account
  app.delete("/api/instagram/accounts/:accountId", protectedRoute, async (req, res) => {
    try {
      const auth = req.auth();
      const clerkId = auth.userId;
      const user = await storage.getUserByClerkId(clerkId!);
      
      if (!user) {
        return res.status(404).json({ message: "User not found" });
      }

      const accounts = await storage.getInstagramAccountsByUserId(user.id);
      const account = accounts.find(a => a.id === req.params.accountId);
      
      if (!account) {
        return res.status(404).json({ message: "Instagram account not found" });
      }

      // Backup automations before disconnecting (so they can be restored later)
      const automations = await storage.getAutomationsByInstagramAccountId(account.id);
      if (automations.length > 0) {
        const backupData = automations.map(a => ({
          type: a.type,
          title: a.title,
          description: a.description,
          config: a.config,
          stats: a.stats,
          isActive: a.isActive,
        }));
        await storage.backupAutomations(user.id, account.instagramUserId, backupData);
        console.log(`Backed up ${automations.length} automations for Instagram account ${account.username}`);
      }

      // Delete automations from primary table
      for (const automation of automations) {
        await storage.deleteAutomation(automation.id);
      }

      // Deactivate the Instagram account (soft delete)
      await storage.deactivateInstagramAccount(account.id);
      res.json({ message: "Account disconnected successfully. Your automations have been saved and will be restored when you reconnect." });
    } catch (error: any) {
      console.error("Error disconnecting Instagram account:", error);
      res.status(500).json({ message: error.message });
    }
  });

  // Get Instagram OAuth URL — generates signed state token for serverless-safe callback
  app.get("/api/instagram/oauth/url", protectedRoute, async (req, res) => {
    try {
      const auth = req.auth();
      const clerkId = auth?.userId;
      if (!clerkId) return res.status(401).json({ message: "Unauthorized" });

      let user = await storage.getUserByClerkId(clerkId);
      if (!user) {
        user = await storage.createUser({ clerkId, email: `user-${clerkId}@instaflow.local` });
      }

      const state = generateOAuthState(user.id.toString());
      const callbackUrl = getInstagramCallbackUrl(req);
      const clientId = process.env.INSTAGRAM_CLIENT_ID;
      if (!clientId) return res.status(500).json({ message: "INSTAGRAM_CLIENT_ID is not configured" });
      const scope = "instagram_business_basic,instagram_business_manage_messages,instagram_business_manage_comments,instagram_business_content_publish,instagram_business_manage_insights";
      const authUrl = `https://www.instagram.com/oauth/authorize?client_id=${clientId}&redirect_uri=${encodeURIComponent(callbackUrl)}&scope=${scope}&response_type=code&state=${encodeURIComponent(state)}`;

      res.json({ authUrl, callbackUrl, clientId });
    } catch (err: any) {
      res.status(500).json({ message: err.message });
    }
  });

  // Instagram OAuth callback endpoint — no Clerk session required, uses signed state token
  app.get("/api/instagram/oauth/callback", async (req, res) => {
    try {
      const { code, error, error_reason, state } = req.query;

      if (error) {
        const errorValue = Array.isArray(error_reason) ? error_reason[0] : (error_reason || error);
        const errorMsg = typeof errorValue === 'string' ? errorValue : 'connection_failed';
        return res.redirect(`/settings?error=${encodeURIComponent(errorMsg)}`);
      }

      if (!code) {
        return res.redirect("/settings?error=no_code");
      }

      // Resolve user via state token (primary) or Clerk session (fallback)
      let user = null;

      if (state && typeof state === 'string') {
        const userId = verifyOAuthState(state);
        if (userId) {
          user = await storage.getUser(userId);
          console.log("[OAuth] Resolved user via state token:", userId);
        }
      }

      if (!user) {
        // Fallback: try Clerk session (works in non-serverless environments)
        try {
          const auth = (req as any).auth?.();
          const clerkId = auth?.userId;
          if (clerkId) {
            user = await storage.getUserByClerkId(clerkId);
            if (!user) {
              user = await storage.createUser({ clerkId, email: `user-${clerkId}@instaflow.local` });
            }
            console.log("[OAuth] Resolved user via Clerk session:", clerkId);
          }
        } catch {}
      }

      if (!user) {
        console.error("[OAuth] Could not identify user — state token missing or expired");
        return res.redirect("/sign-in?redirect_url=/settings");
      }

      // Exchange code for access token
      const callbackUrl = getInstagramCallbackUrl(req);
      console.log("[OAuth] Exchanging code, callbackUrl:", callbackUrl);
      const tokenData = await exchangeCodeForToken(code as string, callbackUrl);

      // Upgrade to long-lived token if possible
      let accessToken = tokenData.access_token;
      let expiresIn = 3600;
      try {
        const longLivedToken = await getLongLivedToken(tokenData.access_token);
        accessToken = longLivedToken.access_token;
        expiresIn = longLivedToken.expires_in || 5184000;
        console.log("[OAuth] Got long-lived token, expires in:", expiresIn);
      } catch (e: any) {
        console.log("[OAuth] Using short-lived token:", e?.message);
      }

      // Fetch Instagram user info
      const userInfo = await getInstagramUserInfo(accessToken, tokenData.user_id.toString());
      console.log("[OAuth] Instagram user:", userInfo.username);

      // Reactivate deactivated account or upsert new one
      const deactivatedAccount = await storage.getDeactivatedInstagramAccount(user.id, userInfo.id);
      if (deactivatedAccount) {
        await storage.reactivateInstagramAccount(deactivatedAccount.id, accessToken, expiresIn);
        console.log("[OAuth] Reactivated account:", userInfo.username);

        const backup = await storage.getAutomationBackup(user.id, userInfo.id);
        if (backup?.automationData && Array.isArray(backup.automationData)) {
          for (const autoData of backup.automationData) {
            await storage.createAutomation({
              userId: user.id,
              instagramAccountId: deactivatedAccount.id,
              type: autoData.type,
              title: autoData.title,
              description: autoData.description,
              config: autoData.config,
              stats: autoData.stats,
              isActive: false,
            });
          }
          await storage.deleteAutomationBackup(user.id, userInfo.id);
          console.log("[OAuth] Restored automations from backup");
        }
      } else {
        await storage.upsertInstagramAccount({
          userId: user.id,
          instagramUserId: userInfo.id,
          username: userInfo.username,
          accessToken,
          expiresIn,
        });
        console.log("[OAuth] Saved new Instagram account:", userInfo.username);
      }

      res.redirect("/settings?success=instagram_connected");
    } catch (error: any) {
      console.error("[OAuth] Callback error:", error);
      res.redirect(`/settings?error=${encodeURIComponent(error?.message || "Connection failed")}`);
    }
  });

  // Connect Instagram account (API endpoint for direct connection)
  app.post("/api/instagram/connect", protectedRoute, async (req, res) => {
    try {
      const { code, redirectUri } = req.body;
      const auth = req.auth();
      const clerkId = auth.userId;

      const user = await storage.getUserByClerkId(clerkId!);
      if (!user) {
        return res.status(404).json({ message: "User not found" });
      }

      // Exchange code for token
      const tokenData = await exchangeCodeForToken(code, redirectUri);

      // Try to get long-lived token, but fall back to short-lived if it fails
      let accessToken = tokenData.access_token;
      let expiresIn = 3600;
      
      try {
        const longLivedToken = await getLongLivedToken(tokenData.access_token);
        accessToken = longLivedToken.access_token;
        expiresIn = longLivedToken.expires_in || 5184000;
      } catch (e) {
        // Continue with short-lived token
      }

      // Get user info
      const userInfo = await getInstagramUserInfo(accessToken, tokenData.user_id.toString());

      let account;
      
      // Check if this account was previously deactivated (disconnected)
      const deactivatedAccount = await storage.getDeactivatedInstagramAccount(user.id, userInfo.id);
      
      if (deactivatedAccount) {
        // Reactivate the existing account
        await storage.reactivateInstagramAccount(deactivatedAccount.id, accessToken, expiresIn);
        console.log(`Reactivated Instagram account: ${userInfo.username}`);
        account = deactivatedAccount;
        
        // Check for backed up automations and restore them
        const backup = await storage.getAutomationBackup(user.id, userInfo.id);
        if (backup && backup.automationData && Array.isArray(backup.automationData)) {
          console.log(`Restoring ${backup.automationData.length} automations from backup`);
          
          for (const autoData of backup.automationData) {
            await storage.createAutomation({
              userId: user.id,
              instagramAccountId: deactivatedAccount.id,
              type: autoData.type,
              title: autoData.title,
              description: autoData.description,
              config: autoData.config,
              stats: autoData.stats,
              isActive: false, // Start as inactive, user can re-enable
            });
          }
          
          // Delete the backup after successful restore
          await storage.deleteAutomationBackup(user.id, userInfo.id);
          console.log("Automations restored and backup cleared");
        }
      } else {
        // Save new account to database (upsert to prevent duplicates)
        account = await storage.upsertInstagramAccount({
          userId: user.id,
          instagramUserId: userInfo.id,
          username: userInfo.username,
          accessToken: accessToken,
          expiresIn: expiresIn
        });
      }

      res.json(account);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Connect Instagram account using a direct access token (from Meta Developer Console)
  app.post("/api/instagram/connect/token", protectedRoute, async (req, res) => {
    try {
      const { accessToken } = req.body;
      if (!accessToken || typeof accessToken !== "string" || accessToken.trim().length < 20) {
        return res.status(400).json({ message: "A valid access token is required" });
      }

      const auth = req.auth();
      const clerkId = auth.userId;
      const user = await storage.getUserByClerkId(clerkId!);
      if (!user) return res.status(404).json({ message: "User not found" });

      const token = accessToken.trim();

      // Try to upgrade to a long-lived token first
      let finalToken = token;
      let expiresIn = 3600;
      try {
        const longLived = await getLongLivedToken(token);
        finalToken = longLived.access_token;
        expiresIn = longLived.expires_in || 5184000;
        console.log("[TokenConnect] Upgraded to long-lived token, expires in:", expiresIn);
      } catch (e: any) {
        console.log("[TokenConnect] Could not upgrade token, using as-is:", e?.message);
      }

      // Fetch Instagram user info from the token
      const userInfo = await getInstagramUserInfo(finalToken, "me");
      if (!userInfo?.id || !userInfo?.username) {
        return res.status(400).json({ message: "Could not retrieve Instagram account info from this token. Make sure it is a valid Instagram user access token." });
      }

      console.log("[TokenConnect] Connecting account:", userInfo.username, userInfo.id);

      // Reactivate if previously disconnected, otherwise upsert
      const deactivated = await storage.getDeactivatedInstagramAccount(user.id, userInfo.id);
      if (deactivated) {
        await storage.reactivateInstagramAccount(deactivated.id, finalToken, expiresIn);
        const backup = await storage.getAutomationBackup(user.id, userInfo.id);
        if (backup?.automationData && Array.isArray(backup.automationData)) {
          for (const autoData of backup.automationData) {
            await storage.createAutomation({
              userId: user.id,
              instagramAccountId: deactivated.id,
              type: autoData.type,
              title: autoData.title,
              description: autoData.description,
              config: autoData.config,
              stats: autoData.stats,
              isActive: false,
            });
          }
          await storage.deleteAutomationBackup(user.id, userInfo.id);
        }
        return res.json({ username: userInfo.username, id: deactivated.id });
      }

      const account = await storage.upsertInstagramAccount({
        userId: user.id,
        instagramUserId: userInfo.id,
        username: userInfo.username,
        accessToken: finalToken,
        expiresIn,
      });

      res.json({ username: userInfo.username, id: account.id });
    } catch (error: any) {
      const detail = error?.response?.data?.error?.message || error?.message || "Failed to connect account";
      console.error("[TokenConnect] Error:", detail);
      res.status(500).json({ message: detail });
    }
  });

  // ========================================
  // AUTOMATION ROUTES
  // ========================================

  // Get all automations for user
  app.get("/api/automations", protectedRoute, async (req, res) => {
    try {
      const auth = req.auth();
      const clerkId = auth.userId;
      const user = await storage.getUserByClerkId(clerkId!);
      
      if (!user) {
        return res.status(404).json({ message: "User not found" });
      }

      const automations = await storage.getAutomationsByUserId(user.id);
      res.json(automations);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Create automation
  app.post("/api/automations", protectedRoute, async (req, res) => {
    try {
      const auth = req.auth();
      const clerkId = auth.userId;
      const user = await storage.getUserByClerkId(clerkId!);
      
      if (!user) {
        return res.status(404).json({ message: "User not found" });
      }

      const data = insertAutomationSchema.parse({ ...req.body, userId: user.id });
      const automation = await storage.createAutomation(data);
      
      res.json(automation);
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ message: "Validation error", errors: error.errors });
      }
      res.status(500).json({ message: error.message });
    }
  });

  // Update automation
  app.patch("/api/automations/:id", protectedRoute, async (req, res) => {
    try {
      const { id } = req.params;
      const auth = req.auth();
      const clerkId = auth.userId;
      const user = await storage.getUserByClerkId(clerkId!);
      
      if (!user) {
        return res.status(404).json({ message: "User not found" });
      }

      const automation = await storage.getAutomation(id);
      if (!automation || automation.userId !== user.id) {
        return res.status(404).json({ message: "Automation not found" });
      }

      await storage.updateAutomation(id, req.body);
      const updated = await storage.getAutomation(id);
      
      res.json(updated);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Delete automation
  app.delete("/api/automations/:id", protectedRoute, async (req, res) => {
    try {
      const { id } = req.params;
      const auth = req.auth();
      const clerkId = auth.userId;
      const user = await storage.getUserByClerkId(clerkId!);
      
      if (!user) {
        return res.status(404).json({ message: "User not found" });
      }

      const automation = await storage.getAutomation(id);
      if (!automation || automation.userId !== user.id) {
        return res.status(404).json({ message: "Automation not found" });
      }

      // Delete associated queue items first
      await storage.deleteQueueItemsByAutomationId(id);
      
      // Then delete the automation
      await storage.deleteAutomation(id);
      res.json({ success: true });
    } catch (error: any) {
      console.error("Error deleting automation:", error);
      res.status(500).json({ message: error.message });
    }
  });

  // ========================================
  // CONTENT GENERATION ROUTES
  // ========================================

  // Generate content
  app.post("/api/content/generate", protectedRoute, async (req, res) => {
    try {
      const auth = req.auth();
      const clerkId = auth.userId;
      const user = await storage.getUserByClerkId(clerkId!);
      
      if (!user) {
        return res.status(404).json({ message: "User not found" });
      }

      const { topic, tone, additionalInstructions } = req.body;
      
      if (!topic) {
        return res.status(400).json({ message: "Topic is required" });
      }

      const generatedText = await generateContent({ topic, tone, additionalInstructions });
      
      const content = await storage.createGeneratedContent({
        userId: user.id,
        topic,
        tone,
        additionalInstructions,
        generatedText
      });

      res.json(content);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Get generated content history
  app.get("/api/content/history", protectedRoute, async (req, res) => {
    try {
      const auth = req.auth();
      const clerkId = auth.userId;
      const user = await storage.getUserByClerkId(clerkId!);
      
      if (!user) {
        return res.status(404).json({ message: "User not found" });
      }

      const limit = req.query.limit ? parseInt(req.query.limit as string) : 50;
      const content = await storage.getGeneratedContent(user.id, limit);
      
      res.json(content);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // ========================================
  // DASHBOARD METRICS ROUTES
  // ========================================

  // Get dashboard metrics
  app.get("/api/metrics", protectedRoute, async (req, res) => {
    try {
      const auth = req.auth();
      const clerkId = auth.userId;
      const user = await storage.getUserByClerkId(clerkId!);
      
      if (!user) {
        return res.status(404).json({ message: "User not found" });
      }

      // Get connected Instagram accounts
      const accounts = await storage.getInstagramAccountsByUserId(user.id);
      
      // Get automations and activity
      const automations = await storage.getAutomationsByUserId(user.id);
      const activities = await storage.getActivityLog(user.id, 100);
      
      // Calculate total replies from all automations
      let totalReplies = 0;
      for (const automation of automations) {
        const stats = automation.stats as any;
        totalReplies += stats?.totalReplies || 0;
      }

      // Calculate activity by day for the chart (last 7 days) based on actual data
      const now = new Date();
      const weekData = [];
      const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
      
      for (let i = 6; i >= 0; i--) {
        const date = new Date(now);
        date.setDate(date.getDate() - i);
        const dayStart = new Date(date);
        dayStart.setHours(0, 0, 0, 0);
        const dayEnd = new Date(date);
        dayEnd.setHours(23, 59, 59, 999);
        
        const dayActivities = activities.filter(a => {
          const activityDate = new Date(a.createdAt);
          return activityDate >= dayStart && activityDate <= dayEnd;
        });
        
        weekData.push({
          name: days[dayStart.getDay()],
          date: dayStart.toISOString().split('T')[0],
          value: dayActivities.length,
          dmsSent: dayActivities.filter(a => a.action === 'dm_sent').length,
          commentsProcessed: dayActivities.filter(a => a.action === 'comment_processed').length,
        });
      }

      res.json({
        accounts: accounts.map(a => ({
          id: a.id,
          username: a.username,
          instagramUserId: a.instagramUserId,
        })),
        stats: {
          totalAccounts: accounts.length,
          activeAutomations: automations.filter(a => a.isActive).length,
          totalAutomations: automations.length,
          totalReplies,
          totalActivities: activities.length,
        },
        chartData: weekData,
      });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // ========================================
  // ACTIVITY LOG ROUTES
  // ========================================

  // Get activity log
  app.get("/api/activity", protectedRoute, async (req, res) => {
    try {
      const auth = req.auth();
      const clerkId = auth.userId;
      const user = await storage.getUserByClerkId(clerkId!);
      
      if (!user) {
        return res.status(404).json({ message: "User not found" });
      }

      const limit = req.query.limit ? parseInt(req.query.limit as string) : 100;
      const activities = await storage.getActivityLog(user.id, limit);
      
      res.json(activities);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // ========================================
  // SCHEDULED MESSAGES ROUTES
  // ========================================

  // Get known users (commenters) who can receive DMs
  app.get("/api/instagram/accounts/:accountId/known-users", protectedRoute, async (req, res) => {
    try {
      const auth = req.auth();
      const clerkId = auth.userId;
      const user = await storage.getUserByClerkId(clerkId!);
      
      if (!user) {
        return res.status(404).json({ message: "User not found" });
      }

      const accounts = await storage.getInstagramAccountsByUserId(user.id);
      const account = accounts.find(a => a.id === req.params.accountId);
      
      if (!account) {
        return res.status(404).json({ message: "Instagram account not found" });
      }

      // Get all tracked followers/commenters for this account
      const followers = await storage.getFollowerTrackingByAccountId(account.id);
      
      // Return only users who have Instagram IDs (can receive DMs)
      const knownUsers = followers
        .filter(f => f.followerInstagramId && f.followerUsername)
        .map(f => ({
          instagramId: f.followerInstagramId,
          username: f.followerUsername,
        }));
      
      res.json(knownUsers);
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Validate username - check if it exists in our tracked users
  app.post("/api/instagram/validate-username", protectedRoute, async (req, res) => {
    try {
      const auth = req.auth();
      const clerkId = auth.userId;
      const user = await storage.getUserByClerkId(clerkId!);
      
      if (!user) {
        return res.status(404).json({ message: "User not found" });
      }

      const { instagramAccountId, username } = req.body;
      
      if (!instagramAccountId || !username) {
        return res.status(400).json({ message: "Missing required fields" });
      }

      const accounts = await storage.getInstagramAccountsByUserId(user.id);
      const account = accounts.find(a => a.id === instagramAccountId);
      
      if (!account) {
        return res.status(403).json({ message: "Instagram account not found" });
      }

      const cleanUsername = username.replace('@', '').toLowerCase();
      
      const follower = await storage.getFollowerByUsername(account.id, cleanUsername);
      if (follower && follower.followerInstagramId) {
        return res.json({
          found: true,
          instagramId: follower.followerInstagramId,
          username: follower.followerUsername,
          source: "follower"
        });
      }
      
      const following = await storage.getFollowingByUsername(account.id, cleanUsername);
      if (following && following.followingInstagramId) {
        return res.json({
          found: true,
          instagramId: following.followingInstagramId,
          username: following.followingUsername,
          source: "following"
        });
      }
      
      res.json({
        found: false,
        message: "User not found in your tracked interactions. They need to comment on your posts or message you first, or you can enter their Instagram User ID manually."
      });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // Register manual Instagram ID for a username
  app.post("/api/instagram/register-manual-id", protectedRoute, async (req, res) => {
    try {
      const auth = req.auth();
      const clerkId = auth.userId;
      const user = await storage.getUserByClerkId(clerkId!);
      
      if (!user) {
        return res.status(404).json({ message: "User not found" });
      }

      const { instagramAccountId, username, instagramId } = req.body;
      
      if (!instagramAccountId || !username || !instagramId) {
        return res.status(400).json({ message: "Missing required fields" });
      }

      const cleanInstagramId = instagramId.toString().trim();
      if (!/^\d{10,25}$/.test(cleanInstagramId)) {
        return res.status(400).json({ message: "Invalid Instagram User ID format. It should be a numeric ID (10-25 digits)." });
      }

      const accounts = await storage.getInstagramAccountsByUserId(user.id);
      const account = accounts.find(a => a.id === instagramAccountId);
      
      if (!account) {
        return res.status(403).json({ message: "Instagram account not found" });
      }

      await storage.upsertFollowerWithManualId(account.id, username, cleanInstagramId);
      
      res.json({
        success: true,
        message: "User ID registered successfully",
        instagramId: cleanInstagramId
      });
    } catch (error: any) {
      res.status(500).json({ message: error.message });
    }
  });

  // ========================================
  // INSTAGRAM WEBHOOK POST HANDLER
  // ========================================

  // Webhook handler (POST)
  app.post("/api/webhooks/instagram", async (req, res) => {
    try {
      const body = req.body;
      console.log("Webhook received:", JSON.stringify(body, null, 2));

      if (body.object === "instagram") {
        for (const entry of body.entry) {
          const igUserId = entry.id;
          
          // Handle comment webhooks (using entry.changes)
          if (entry.changes && Array.isArray(entry.changes)) {
            for (const change of entry.changes) {
              console.log("Processing change:", change.field);
              
              if (change.field === "comments") {
              // Handle new comment
              const commentData = change.value;
              console.log("Received comment:", commentData);
              
              // Check for duplicate webhook delivery
              const commentDedupKey = `comment:${commentData.id}`;
              if (isWebhookDuplicate(commentDedupKey)) {
                console.log(`Duplicate webhook for comment ${commentData.id}, skipping`);
                continue;
              }
              
              // Find Instagram account - try business ID first, then regular ID
              let account = await storage.getInstagramAccountByBusinessId(igUserId);
              
              if (!account) {
                // Try by regular Instagram user ID
                account = await storage.getInstagramAccountByInstagramUserId(igUserId);
              }
              
              // If still not found, try to find account by matching the media ID in automations
              if (!account && commentData.media?.id) {
                console.log("Trying to find account by media ID in automations:", commentData.media.id);
                const allAutomations = await storage.getAllActiveAutomations();
                for (const automation of allAutomations) {
                  const config = automation.config as any;
                  // Check if this automation targets this media or has no media filter (all posts)
                  if (automation.type === "comment_to_dm" && 
                      (!config?.mediaId || config.mediaId === commentData.media.id)) {
                    account = await storage.getInstagramAccount(automation.instagramAccountId);
                    if (account) {
                      console.log("Found account via automation media match:", account.username);
                      break;
                    }
                  }
                }
              }
              
              if (!account) {
                console.log("No matching Instagram account found for webhook business ID:", igUserId);
                console.log("User may need to reconnect their Instagram account to link the business ID.");
                continue;
              }
              
              // If account found but doesn't have business ID set, update it for faster future lookups
              if (!account.igBusinessAccountId) {
                console.log("Linking business ID to account:", account.id);
                await storage.updateInstagramAccountBusinessId(account.id, igUserId);
              }

              // Get active comment_to_dm automations for this account
              const automations = await storage.getAutomationsByInstagramAccountId(account.id);
              const activeCommentAutomations = automations.filter(
                a => a.isActive && a.type === "comment_to_dm"
              );

              for (const automation of activeCommentAutomations) {
                const config = automation.config as any;
                const keywords = config?.keywords || [];
                const messageTemplate = config?.messageTemplate || "";
                const targetMediaId = config?.mediaId;

                // Check schedule - skip if outside active hours
                if (!isWithinSchedule(config)) {
                  console.log(`Automation "${automation.title}" skipped - outside scheduled hours`);
                  continue;
                }

                // Check if this comment is on the target media (if specified)
                if (targetMediaId && commentData.media?.id !== targetMediaId) {
                  continue;
                }

                // Check if comment contains any trigger keywords
                const commentText = (commentData.text || "").toLowerCase();
                const matchedKeyword = keywords.find((kw: string) => 
                  commentText.includes(kw.toLowerCase())
                );

                if (matchedKeyword) {
                  console.log(`Keyword "${matchedKeyword}" matched in comment`);
                  
                  // Check if this comment has already been processed for this automation
                  const alreadyProcessed = await storage.isCommentProcessed(account.id, commentData.id, automation.id);
                  if (alreadyProcessed) {
                    console.log(`Comment ${commentData.id} already processed for automation ${automation.id}, skipping`);
                    continue;
                  }
                  
                  const commenterUsername = commentData.from?.username || "friend";
                  const commenterUserId = commentData.from?.id;
                  const delaySeconds = config?.delaySeconds || 0;
                  const links = config?.links || [];
                  
                  // Auto-track commenter for future reference
                  if (commenterUserId) {
                    try {
                      const existingFollower = await storage.getFollowerTracking(account.id, commenterUserId);
                      if (!existingFollower) {
                        await storage.createFollowerTracking({
                          instagramAccountId: account.id,
                          followerInstagramId: commenterUserId,
                          followerUsername: commenterUsername,
                          isFollowing: false,
                          firstFollowedAt: new Date(),
                          lastFollowedAt: new Date()
                        });
                        console.log(`Auto-tracked commenter: ${commenterUsername} (ID: ${commenterUserId})`);
                      } else if (!existingFollower.followerUsername && commenterUsername) {
                        await storage.updateFollowerTracking(existingFollower.id, { 
                          followerUsername: commenterUsername 
                        });
                      }
                    } catch (trackErr: any) {
                      console.log("Error auto-tracking commenter:", trackErr?.message);
                    }
                  }
                  
                  // Replace template variables
                  const templateVars = {
                    username: commenterUsername,
                    keyword: matchedKeyword,
                  };
                  
                  let processedMessage = replaceTemplateVariables(messageTemplate, templateVars);

                  // Separate button links from plain text links
                  const hasButtonLinks = links.some((l: any) => l.isButton && l.label);
                  const plainLinks = links.filter((l: any) => !l.isButton || !l.label);

                  // Append only plain (non-button) links as text
                  if (plainLinks.length > 0) {
                    processedMessage += formatLinksAsButtons(plainLinks);
                  }
                  
                  // Apply delay if configured
                  if (delaySeconds > 0) {
                    console.log(`Waiting ${delaySeconds} seconds before sending...`);
                    await delay(delaySeconds * 1000);
                  }
                  
                  // Mark comment as processed FIRST to prevent duplicate processing
                  await storage.markCommentProcessed(
                    account.id,
                    commentData.id,
                    automation.id,
                    "processing"
                  );
                  
                  // Process the comment
                  try {
                    const accessToken = account.accessToken;
                    const igBusinessId = account.igBusinessAccountId || igUserId;
                    
                    if (!accessToken) {
                      throw new Error("Account access token is missing");
                    }
                    
                    let dmSent = false;
                    
                    // Try to send DM with button support when button links are configured
                    try {
                      if (hasButtonLinks && commenterUserId) {
                        // Send as Generic Template with clickable buttons using the commenter's user ID
                        console.log("Sending button DM to commenter:", commenterUsername);
                        await sendDirectMessageWithButtons({
                          accessToken,
                          recipientId: commenterUserId,
                          message: processedMessage,
                          links,
                          igBusinessAccountId: account.igBusinessAccountId || undefined,
                          pageAccessToken: account.pageAccessToken || undefined,
                        });
                        dmSent = true;
                        console.log("Button DM sent successfully to", commenterUsername);
                      } else {
                        // No button links — use private reply (links already appended as text above)
                        console.log("Sending DM to commenter:", commenterUsername);
                        await sendPrivateReply(
                          accessToken,
                          igBusinessId,
                          commentData.id,
                          processedMessage
                        );
                        dmSent = true;
                        console.log("DM sent successfully to", commenterUsername);
                      }
                    } catch (dmErr: any) {
                      console.log("DM send failed, trying fallback:", dmErr?.response?.data?.error?.message || dmErr?.message);
                      // Fallback: if button DM failed, try plain private reply with links as text
                      if (hasButtonLinks) {
                        try {
                          const fallbackMsg = processedMessage + formatLinksAsButtons(links.filter((l: any) => l.isButton && l.label));
                          await sendPrivateReply(accessToken, igBusinessId, commentData.id, fallbackMsg);
                          dmSent = true;
                          console.log("Fallback plain DM sent to", commenterUsername);
                        } catch (fallErr: any) {
                          console.log("Fallback DM also failed:", fallErr?.response?.data?.error?.message || fallErr?.message);
                        }
                      }
                    }
                    
                    // Send public comment reply if enabled (regardless of DM status)
                    if (config?.commentReplyEnabled && config?.commentReplyTemplate) {
                      const processedCommentReply = replaceTemplateVariables(config.commentReplyTemplate, templateVars);
                      try {
                        await replyToComment(accessToken, commentData.id, processedCommentReply);
                        console.log("Public comment reply sent");
                      } catch (commentReplyError: any) {
                        console.log("Comment reply failed:", commentReplyError?.message);
                      }
                    }

                    // Update automation stats
                    const currentStats = automation.stats as any || {};
                    await storage.updateAutomation(automation.id, {
                      stats: {
                        ...currentStats,
                        totalReplies: (currentStats.totalReplies || 0) + 1,
                        lastTriggered: new Date().toISOString(),
                      }
                    });

                    // Mark comment as processed to prevent duplicates
                    await storage.markCommentProcessed(
                      account.id, 
                      commentData.id, 
                      automation.id, 
                      dmSent ? "dm_sent" : "comment_reply"
                    );
                    console.log(`Comment ${commentData.id} marked as processed`);

                    // Log activity
                    await storage.createActivityLog({
                      userId: account.userId,
                      automationId: automation.id,
                      action: dmSent ? "dm_sent" : "comment_reply_sent",
                      targetUsername: commenterUsername,
                      details: `Sent ${dmSent ? 'DM' : 'comment reply'} for keyword "${matchedKeyword}"`,
                    });
                  } catch (sendError: any) {
                    console.log("Automation processing error:", sendError?.message);
                  }
                }
              }
              } else if (change.field === "messages") {
                // Handle new message from changes
                const message = change.value;
                console.log("Received message from changes:", message);
              }
            }
          }
          
          // Handle DM webhooks (using entry.messaging)
          if (entry.messaging && Array.isArray(entry.messaging)) {
            for (const messageEvent of entry.messaging) {
              console.log("Processing messaging event:", messageEvent);
              
              const senderId = messageEvent.sender?.id;
              const messageText = messageEvent.message?.text;
              
              if (senderId && messageText) {
                console.log(`DM from ${senderId}: ${messageText}`);
                
                // Find Instagram account for this recipient using business account ID
                // The webhook sends igBusinessAccountId, not instagramUserId
                const account = await storage.getInstagramAccountByBusinessId(igUserId);
                
                if (!account) {
                  console.log("No matching Instagram account found for business ID:", igUserId);
                  continue;
                }
                
                console.log("Found matching account:", account.username);

                // Get active auto_dm_reply automations for this account (removed welcome_message)
                const automations = await storage.getAutomationsByInstagramAccountId(account.id);
                const activeDmAutomations = automations.filter(
                  (a: any) => a.isActive && (a.type === "auto_dm_reply" || a.type === "mention_reply")
                );

                for (const automation of activeDmAutomations) {
                  const config = automation.config as any;
                  const triggerWords = config?.keywords || config?.triggerWords || [];
                  const messageTemplate = config?.messageTemplate || "";
                  const links = config?.links || [];
                  const delaySeconds = config?.delaySeconds || 0;
                  
                  // Check schedule
                  if (!isWithinSchedule(config)) {
                    console.log(`Automation ${automation.title} skipped - outside schedule`);
                    continue;
                  }

                  const messageTextLower = messageText.toLowerCase();
                  const matchedKeyword = triggerWords.find((tw: string) => messageTextLower.includes(tw.toLowerCase()));
                  const keywordMatch = triggerWords.length === 0 || matchedKeyword;

                  if (keywordMatch && messageTemplate) {
                    console.log(`${automation.type} triggered for automation:`, automation.title);
                    
                    // Apply delay if configured
                    if (delaySeconds > 0) {
                      console.log(`Waiting ${delaySeconds} seconds before sending...`);
                      await delay(delaySeconds * 1000);
                    }
                    
                    try {
                      const templateVars = {
                        username: senderId,
                        keyword: matchedKeyword || '',
                      };
                      
                      const replyMessage = replaceTemplateVariables(messageTemplate, templateVars);
                      
                      console.log("Sending DM reply with button support");
                      
                      // Use button-enabled function if any links are marked as buttons
                      const hasButtonLinks = links.some((l: any) => l.isButton);
                      if (hasButtonLinks) {
                        await sendDirectMessageWithButtons({
                          accessToken: account.accessToken,
                          recipientId: senderId,
                          message: replyMessage,
                          links,
                          igBusinessAccountId: account.igBusinessAccountId || undefined,
                          pageAccessToken: account.pageAccessToken || undefined
                        });
                      } else {
                        let fullMessage = replyMessage;
                        if (links.length > 0) {
                          fullMessage += formatLinksAsButtons(links);
                        }
                        await sendDirectMessage({
                          accessToken: account.accessToken,
                          recipientId: senderId,
                          message: fullMessage,
                          igBusinessAccountId: account.igBusinessAccountId || undefined,
                          pageAccessToken: account.pageAccessToken || undefined
                        });
                      }
                      
                      console.log("DM reply sent successfully to", senderId);
                      
                      const currentStats = automation.stats as any || {};
                      await storage.updateAutomation(automation.id, {
                        stats: {
                          ...currentStats,
                          totalReplies: (currentStats.totalReplies || 0) + 1,
                          lastTriggered: new Date().toISOString(),
                        }
                      });
                      
                      await storage.createActivityLog({
                        userId: account.userId,
                        automationId: automation.id,
                        action: "dm_auto_reply",
                        targetUsername: senderId,
                        details: `Auto-replied to DM: "${messageText.substring(0, 50)}..."`,
                      });
                    } catch (replyError: any) {
                      console.log("DM reply could not be sent:", replyError?.response?.data?.error?.message || replyError?.message);
                    }
                  }
                }
              }
              
              // Handle story reactions
              const storyReaction = messageEvent.reaction;
              if (senderId && storyReaction) {
                console.log(`Story reaction from ${senderId}:`, storyReaction);
                
                const account = await storage.getInstagramAccountByBusinessId(igUserId);
                if (account) {
                  const automations = await storage.getAutomationsByInstagramAccountId(account.id);
                  const storyAutomations = automations.filter(
                    (a: any) => a.isActive && a.type === "story_reaction"
                  );
                  
                  for (const automation of storyAutomations) {
                    const config = automation.config as any;
                    const messageTemplate = config?.messageTemplate || "";
                    const links = config?.links || [];
                    const delaySeconds = config?.delaySeconds || 0;
                    
                    // Check schedule
                    if (!isWithinSchedule(config)) {
                      console.log(`Story reaction automation ${automation.title} skipped - outside schedule`);
                      continue;
                    }
                    
                    if (messageTemplate) {
                      console.log("Story reaction automation triggered:", automation.title);
                      
                      if (delaySeconds > 0) {
                        await delay(delaySeconds * 1000);
                      }
                      
                      try {
                        const templateVars = { username: senderId };
                        const replyMessage = replaceTemplateVariables(messageTemplate, templateVars);
                        
                        // Use button-enabled function if any links are marked as buttons
                        const hasButtonLinks = links.some((l: any) => l.isButton);
                        if (hasButtonLinks) {
                          await sendDirectMessageWithButtons({
                            accessToken: account.accessToken,
                            recipientId: senderId,
                            message: replyMessage,
                            links,
                            igBusinessAccountId: account.igBusinessAccountId || undefined,
                            pageAccessToken: account.pageAccessToken || undefined
                          });
                        } else {
                          let fullMessage = replyMessage;
                          if (links.length > 0) {
                            fullMessage += formatLinksAsButtons(links);
                          }
                          await sendDirectMessage({
                            accessToken: account.accessToken,
                            recipientId: senderId,
                            message: fullMessage,
                            igBusinessAccountId: account.igBusinessAccountId || undefined,
                            pageAccessToken: account.pageAccessToken || undefined
                          });
                        }
                        console.log("Story reaction reply sent to", senderId);
                        
                        const currentStats = automation.stats as any || {};
                        await storage.updateAutomation(automation.id, {
                          stats: {
                            ...currentStats,
                            totalReplies: (currentStats.totalReplies || 0) + 1,
                            lastTriggered: new Date().toISOString(),
                          }
                        });
                        
                        await storage.createActivityLog({
                          userId: account.userId,
                          automationId: automation.id,
                          action: "story_reaction_reply",
                          targetUsername: senderId,
                          details: `Replied to story reaction`,
                        });
                      } catch (err: any) {
                        console.log("Story reaction reply failed:", err?.message);
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }

      res.sendStatus(200);
    } catch (error: any) {
      console.error("Webhook error:", error);
      res.sendStatus(500);
    }
  });

  // ========================================
  // AUTOMATIC TOKEN REFRESH
  // ========================================
  
  // Refresh tokens that are close to expiring (within 10 days of 60-day expiration)
  // This runs every 6 hours to ensure tokens stay fresh
  const TOKEN_REFRESH_THRESHOLD_DAYS = 10;
  const TOKEN_REFRESH_INTERVAL = 6 * 60 * 60 * 1000; // 6 hours
  
  async function refreshExpiringTokens() {
    try {
      console.log("[Token Refresh] Checking for tokens that need refreshing...");
      const accounts = await storage.getAllActiveInstagramAccounts();
      
      for (const account of accounts) {
        try {
          // Calculate when the token expires using dedicated tokenRefreshedAt field
          const tokenRefreshDate = account.tokenRefreshedAt || account.createdAt;
          const tokenAgeMs = Date.now() - new Date(tokenRefreshDate).getTime();
          const tokenAgeDays = tokenAgeMs / (1000 * 60 * 60 * 24);
          const expiresInDays = (account.expiresIn || 5184000) / (60 * 60 * 24); // Default 60 days
          const daysUntilExpiry = expiresInDays - tokenAgeDays;
          
          console.log(`[Token Refresh] Account @${account.username}: Token age ${tokenAgeDays.toFixed(1)} days, expires in ${daysUntilExpiry.toFixed(1)} days`);
          
          // Refresh if token expires within threshold
          if (daysUntilExpiry <= TOKEN_REFRESH_THRESHOLD_DAYS && daysUntilExpiry > 0) {
            console.log(`[Token Refresh] Refreshing token for @${account.username}...`);
            
            try {
              const refreshedToken = await refreshLongLivedToken(account.accessToken);
              await storage.updateInstagramAccountToken(
                account.id,
                refreshedToken.access_token,
                refreshedToken.expires_in || 5184000
              );
              console.log(`[Token Refresh] Successfully refreshed token for @${account.username}, new expiry: ${(refreshedToken.expires_in / 86400).toFixed(0)} days`);
            } catch (refreshError: any) {
              console.error(`[Token Refresh] Failed to refresh token for @${account.username}:`, refreshError?.message);
              
              // If refresh fails, try Facebook token refresh as fallback
              if (account.pageAccessToken) {
                try {
                  console.log(`[Token Refresh] Trying Facebook token refresh for @${account.username}...`);
                  const fbRefreshed = await getFacebookLongLivedToken(account.pageAccessToken);
                  await storage.updateInstagramAccountToken(
                    account.id,
                    fbRefreshed.access_token,
                    fbRefreshed.expires_in || 5184000
                  );
                  console.log(`[Token Refresh] Successfully refreshed via Facebook for @${account.username}`);
                } catch (fbError: any) {
                  console.error(`[Token Refresh] Facebook refresh also failed for @${account.username}:`, fbError?.message);
                }
              }
            }
          } else if (daysUntilExpiry <= 0) {
            console.log(`[Token Refresh] Token for @${account.username} has already expired. User needs to reconnect.`);
          }
        } catch (err: any) {
          console.error(`[Token Refresh] Error processing account ${account.id}:`, err?.message);
        }
      }
      
      console.log("[Token Refresh] Token refresh check completed.");
    } catch (err: any) {
      console.error("[Token Refresh] Error during token refresh:", err?.message);
    }
  }
  
  // Run token refresh on startup and every 6 hours
  setTimeout(refreshExpiringTokens, 30000); // Initial check 30 seconds after startup
  setInterval(refreshExpiringTokens, TOKEN_REFRESH_INTERVAL);

  return httpServer;
}
