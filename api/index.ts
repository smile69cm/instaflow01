import express, { type Request, Response, NextFunction } from "express";
import { registerRoutes } from "../server/routes";
import { createServer } from "http";
import crypto from "crypto";

const app = express();
app.set("trust proxy", 1);

declare module "http" {
  interface IncomingMessage {
    rawBody: unknown;
  }
}

app.use(
  express.json({
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  }),
);

app.use(express.urlencoded({ extended: false }));

// Health check endpoints — before any other middleware, no auth needed
app.route("/api/health")
  .get((_req, res) => { res.json({ status: "ok", timestamp: new Date().toISOString() }); })
  .head((_req, res) => { res.status(200).end(); });

app.route("/health")
  .get((_req, res) => { res.json({ status: "ok", timestamp: new Date().toISOString() }); })
  .head((_req, res) => { res.status(200).end(); });

app.all("/ping", (req, res) => {
  req.method === "HEAD" ? res.status(200).end() : res.send("pong");
});

// ========================================================
// INSTAGRAM WEBHOOK VERIFICATION — must be BEFORE Clerk
// Meta sends unauthenticated GET requests to verify the webhook
// ========================================================
app.get("/api/webhooks/instagram", (req, res) => {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];
  const expected = process.env.INSTAGRAM_WEBHOOK_VERIFY_TOKEN;

  console.log("[Webhook] Verification attempt:", {
    mode,
    tokenMatch: token === expected,
    expected: expected ? `${String(expected).slice(0, 4)}...` : "NOT SET",
  });

  if (mode === "subscribe" && token === expected) {
    console.log("[Webhook] Verified — responding with challenge");
    res.status(200).send(challenge);
  } else {
    console.warn("[Webhook] FAILED — returning 403");
    res.sendStatus(403);
  }
});

// Logging middleware
app.use((req, res, next) => {
  const start = Date.now();
  const path = req.path;
  res.on("finish", () => {
    const duration = Date.now() - start;
    if (path.startsWith("/api")) {
      console.log(`${req.method} ${path} ${res.statusCode} in ${duration}ms`);
    }
  });
  next();
});

// Initialize routes once and store the promise
const httpServer = createServer(app);
let initialized = false;
const initPromise = registerRoutes(httpServer, app)
  .then(() => {
    app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
      const status = err.status || err.statusCode || 500;
      const message = err.message || "Internal Server Error";
      res.status(status).json({ message });
    });
    initialized = true;
  })
  .catch((err) => {
    console.error("Failed to initialize routes:", err);
  });

// Exported handler: awaits initialization before processing any request
async function handler(req: Request, res: Response) {
  if (!initialized) {
    await initPromise;
  }
  app(req, res);
}

export default handler;
