import { existsSync } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".ico": "image/x-icon",
};

function resolvePublicDir(): string {
  const candidates = [
    path.resolve(process.cwd(), "public"),
    path.resolve(CURRENT_DIR, "../../public"),
    path.resolve(CURRENT_DIR, "../../../public"),
  ];
  for (const candidate of candidates) {
    if (existsSync(path.join(candidate, "landing", "index.html"))) {
      return candidate;
    }
  }
  return path.resolve(process.cwd(), "public");
}

function contentTypeFor(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_TYPES[ext] ?? "application/octet-stream";
}

function sendNotFound(reply: FastifyReply, request: FastifyRequest): FastifyReply {
  return reply.status(404).send({
    error: {
      code: "NOT_FOUND",
      message: "Endpoint not found.",
      requestId: request.id,
    },
  });
}

async function serveSafeFile(
  rootRealDir: string,
  relPath: string,
  reply: FastifyReply,
  request: FastifyRequest
): Promise<FastifyReply> {
  if (!relPath || relPath.includes("\0") || relPath.includes("\\")) {
    return sendNotFound(reply, request);
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(relPath);
  } catch {
    return sendNotFound(reply, request);
  }

  if (decoded.includes("\0") || decoded.includes("\\")) {
    return sendNotFound(reply, request);
  }

  const normalizedRel = decoded.replace(/^\/+/, "");
  if (!normalizedRel) {
    return sendNotFound(reply, request);
  }

  const candidate = path.resolve(rootRealDir, normalizedRel);
  if (candidate !== rootRealDir && !candidate.startsWith(rootRealDir + path.sep)) {
    return sendNotFound(reply, request);
  }

  try {
    const resolvedReal = await realpath(candidate);
    if (!resolvedReal.startsWith(rootRealDir + path.sep)) {
      return sendNotFound(reply, request);
    }
    const info = await stat(resolvedReal);
    if (!info.isFile()) {
      return sendNotFound(reply, request);
    }
    const body = await readFile(resolvedReal);
    return reply.status(200).type(contentTypeFor(resolvedReal)).send(body);
  } catch {
    return sendNotFound(reply, request);
  }
}

export async function uiRoutes(app: FastifyInstance): Promise<void> {
  const publicDir = resolvePublicDir();
  const publicRealDir = existsSync(publicDir) ? await realpath(publicDir) : publicDir;
  const assetsDir = path.join(publicRealDir, "assets");
  const assetsRealDir = existsSync(assetsDir) ? await realpath(assetsDir) : assetsDir;

  const serveLanding = async (request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> => {
    return serveSafeFile(publicRealDir, "landing/index.html", reply, request);
  };

  app.get("/", serveLanding);
  app.get("/landing", serveLanding);
  app.get("/landing/index.html", serveLanding);

  app.get("/share.jpg", async (request: FastifyRequest, reply: FastifyReply) => {
    return serveSafeFile(publicRealDir, "share.jpg", reply, request);
  });

  app.get("/icon.svg", async (request: FastifyRequest, reply: FastifyReply) => {
    return serveSafeFile(publicRealDir, "icon.svg", reply, request);
  });

  app.get("/favicon.svg", async (request: FastifyRequest, reply: FastifyReply) => {
    return serveSafeFile(publicRealDir, "favicon.svg", reply, request);
  });

  app.get("/favicon-32x32.png", async (request: FastifyRequest, reply: FastifyReply) => {
    return serveSafeFile(publicRealDir, "favicon-32x32.png", reply, request);
  });

  app.get("/favicon.ico", async (request: FastifyRequest, reply: FastifyReply) => {
    return serveSafeFile(publicRealDir, "favicon.ico", reply, request);
  });

  app.get("/assets/*", async (request: FastifyRequest, reply: FastifyReply) => {
    const wildcard = (request.params as { "*"?: string })["*"] ?? "";
    return serveSafeFile(assetsRealDir, wildcard, reply, request);
  });
}
