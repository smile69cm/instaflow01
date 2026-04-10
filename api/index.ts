import express, { type Request, Response, NextFunction } from "express";
import { registerRoutes } from "../server/routes";
import { createServer } from "http";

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

// Health check endpoints - before any other middleware, no auth needed
app.route("/api/health")
  .get((_req, res) => { res.json({ status: "ok", timestamp: new Date().toISOString() }); })
  .head((_req, res) => { res.status(200).end(); });

app.route("/health")
  .get((_req, res) => { res.json({ status: "ok", timestamp: new Date().toISOString() }); })
  .head((_req, res) => { res.status(200).end(); });

app.all("/ping", (req, res) => {
  req.method === "HEAD" ? res.status(200).end() : res.send("pong");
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
    // Error handler must be registered AFTER all routes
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
