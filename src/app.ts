import type { IncomingMessage, ServerResponse } from "node:http";
import crypto from "node:crypto";
import fastifyCookie from "@fastify/cookie";
import fastifyCors from "@fastify/cors";
import fastifyHelmet from "@fastify/helmet";
import fastifyRateLimit from "@fastify/rate-limit";
import fastifySwagger from "@fastify/swagger";
import fastify, { type FastifyInstance, type FastifyServerOptions } from "fastify";
import { env } from "./config/env.js";
import { httpRequestDuration } from "./lib/metrics.js";
import { getLoggerConfig } from "./lib/logger.js";
import { errorHandler } from "./middleware/error-handler.js";
import { authRoutes } from "./routes/auth.routes.js";
import { healthRoutes } from "./routes/health.routes.js";
import { taskRoutes } from "./routes/task.routes.js";
import { workspaceRoutes } from "./routes/workspace.routes.js";
import { metricsRoutes } from "./routes/metrics.routes.js";
import { uiRoutes } from "./routes/ui.routes.js";

export function buildApp(opts: FastifyServerOptions = {}): FastifyInstance {
  const app = fastify({
    logger: getLoggerConfig(),
    trustProxy:
      env.TRUST_PROXY_HOPS > 0 ? (_addr: string, hop: number) => hop <= env.TRUST_PROXY_HOPS : false,
    bodyLimit: env.BODY_LIMIT_BYTES,
    genReqId(req) {
      const incoming = req.headers["x-request-id"];
      if (typeof incoming === "string" && incoming.trim().length > 0) {
        return incoming.trim();
      }
      return `req_${crypto.randomUUID()}`;
    },
    ...opts,
  });

  // Request latency histogram, labelled by route *template* (never the raw URL) to bound cardinality.
  // Registered at the root so it observes every route, not just those in an encapsulated plugin.
  if (env.ENABLE_METRICS) {
    app.addHook("onResponse", async (request, reply) => {
      const route = request.routeOptions?.url ?? "unmatched";
      if (route === "/metrics") return;
      httpRequestDuration
        .labels(request.method, route, String(reply.statusCode))
        .observe(reply.elapsedTime / 1000);
    });
  }

  // Centralized Error Handler
  app.setErrorHandler(errorHandler);

  // Custom Not Found Handler conforming to standard error envelope
  app.setNotFoundHandler((request, reply) => {
    reply.status(404).send({
      error: {
        code: "NOT_FOUND",
        message: "Endpoint not found.",
        requestId: request.id,
      },
    });
  });

  // Security headers. The landing page uses inline styles; Swagger UI needs inline scripts too.
  app.register(fastifyHelmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
        fontSrc: ["'self'", "https://fonts.gstatic.com", "data:"],
        scriptSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", "data:"],
        objectSrc: ["'none'"],
        frameAncestors: ["'none'"],
        upgradeInsecureRequests: null,
      },
    },
    hsts: env.NODE_ENV === "production" ? { maxAge: 63_072_000, includeSubDomains: true } : false,
  });

  // CORS
  app.register(fastifyCors, {
    origin: env.CORS_ORIGIN === "*" ? true : env.CORS_ORIGIN,
    credentials: true,
  });

  // Cookies
  app.register(fastifyCookie, {
    secret: env.SESSION_SECRET,
  });

  // Rate Limiting
  app.register(fastifyRateLimit, {
    max: env.RATE_LIMIT_MAX,
    timeWindow: env.RATE_LIMIT_WINDOW_MS,
    // Loopback is only exempt outside production so health checks/tests are never throttled,
    // while a misconfigured proxy cannot turn into a production rate-limit bypass.
    allowList: env.NODE_ENV === "production" ? [] : ["127.0.0.1"],
  });

  // OpenAPI Swagger Documentation
  app.register(fastifySwagger, {
    openapi: {
      info: {
        title: "Latch: Secure API and PostgreSQL Backend Foundation",
        description:
          "Production-grade, security-first API built directly on PostgreSQL with explicit boundaries, parameterized SQL, RBAC, and transactions.",
        version: "1.0.0",
      },
      servers: [
        {
          url: `http://${env.HOST === "0.0.0.0" ? "localhost" : env.HOST}:${env.PORT}`,
          description: "Current Server",
        },
      ],
      components: {
        securitySchemes: {
          bearerAuth: {
            type: "http",
            scheme: "bearer",
            bearerFormat: "hex-token",
            description: "Opaque session token (or use HttpOnly 'latch_session' cookie)",
          },
          cookieAuth: {
            type: "apiKey",
            in: "cookie",
            name: "latch_session",
            description: "Session cookie set upon login or registration",
          },
        },
      },
      security: [{ bearerAuth: [] }, { cookieAuth: [] }],
    },
  });

  if (env.ENABLE_DOCS) {
    // Lazy import: @fastify/swagger-ui pulls in ESM-only deps that Vercel's CJS loader rejects,
    // so deployments with ENABLE_DOCS=false must never load it.
    app.register(async (docs) => {
      const { default: fastifySwaggerUi } = await import("@fastify/swagger-ui");
      await docs.register(fastifySwaggerUi, {
        routePrefix: "/docs",
        uiConfig: {
          docExpansion: "list",
          deepLinking: true,
        },
      });
    });
  }

  // Register Routes
  app.register(uiRoutes);
  app.register(healthRoutes);
  if (env.ENABLE_METRICS) {
    app.register(metricsRoutes);
  }
  app.register(authRoutes, { prefix: "/api/v1" });
  app.register(workspaceRoutes, { prefix: "/api/v1" });
  app.register(taskRoutes, { prefix: "/api/v1" });

  return app;
}

// Vercel entrypoint: forwards each request to a lazily built Fastify instance.
// Long-running hosts use src/server.ts instead.
let vercelApp: FastifyInstance | undefined;

export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  vercelApp ??= buildApp();
  await vercelApp.ready();
  vercelApp.server.emit("request", req, res);
}
