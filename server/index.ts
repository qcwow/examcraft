import express from 'express';
import cors from 'cors';
import path from 'node:path';
import fs from 'node:fs';
import authRoutes from './routes/auth.ts';
import { authMiddleware, isSecureRequest } from './shared/authContext.ts';
import settingsRoutes from './routes/settings.ts';
import coursesRoutes from './routes/courses.ts';
import materialsRoutes from './routes/materials.ts';
import chaptersRoutes from './routes/chapters.ts';
import { questionRoutes as questionsRoutes } from './modules/question/index.ts';
import { examRoutes as examsRoutes, startExamGradingRecoveryScheduler } from './modules/exam/index.ts';
import analyticsRoutes from './routes/analytics.ts';
import kpEngineRoutes from './routes/kpEngine.ts';
import specialtiesRoutes from './routes/specialties.ts';
import studyHubRoutes from './routes/studyHub.ts';
import aiUsageRoutes from './routes/aiUsage.ts';
import questionAiRoutes from './routes/questionAi.ts';
import mediaRoutes from './routes/media.ts';
import { aiAgentRoutes } from './modules/ai-agent/index.ts';
import { questionImportRoutes, recoverInterruptedImportJobs } from './modules/question-import/index.ts';
import { handwritingRoutes } from './modules/handwriting/index.ts';
import { personalNotesRoutes } from './modules/personal-notes/index.ts';
import { commentsRoutes, notificationsRoutes } from './modules/comments/index.ts';
import { resumePendingOcrJobs } from './services/ocr.ts';
import { recoverInterruptedBatchFillJobs } from './services/batchFill.service.ts';
import { AiQuotaExceededError } from './services/aiMetering.ts';
import { HttpError } from './services/permissions.ts';
import { getClientIp, getClientUserAgent, logSecurityAudit } from './services/securityAudit.ts';

const app = express();
const PORT = Number(process.env.PORT) || 3001;
const HOST = process.env.HOST || (process.env.NODE_ENV === 'production' ? '0.0.0.0' : '127.0.0.1');

// Disable Express fingerprint header
app.disable('x-powered-by');

// Trust reverse proxy headers ONLY when explicitly configured (e.g. behind Caddy/Nginx TLS terminator)
if (process.env.TRUST_PROXY === '1' || process.env.TRUST_PROXY === 'true') {
  app.set('trust proxy', 1);
}

// Parse explicit CORS allowlist (never wildcard '*'!)
function getAllowedOrigins(): Set<string> {
  const allowed = new Set<string>();
  const raw = String(process.env.CORS_ALLOWED_ORIGINS || '').trim();
  if (raw) {
    for (const part of raw.split(',')) {
      const clean = part.trim().replace(/\/+$/, '');
      if (clean) allowed.add(clean);
    }
  }
  if (process.env.NODE_ENV !== 'production') {
    allowed.add('http://localhost:5173');
    allowed.add('http://127.0.0.1:5173');
    allowed.add(`http://localhost:${PORT}`);
    allowed.add(`http://127.0.0.1:${PORT}`);
  }
  return allowed;
}

function isOriginTrustedForRequest(originHeader: string, req: express.Request): boolean {
  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(originHeader);
  } catch {
    return false;
  }
  const normalized = `${parsedOrigin.protocol}//${parsedOrigin.host}`;
  const allowlist = getAllowedOrigins();
  if (allowlist.has(normalized)) return true;

  // Same-origin match against request Host header
  const hostHeader = String(req.headers['x-forwarded-host'] && app.get('trust proxy') ? req.headers['x-forwarded-host'] : req.headers.host || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  if (hostHeader && parsedOrigin.host.toLowerCase() === hostHeader) {
    return true;
  }
  return false;
}

// Strict origin-checked CORS (no Access-Control-Allow-Origin: *)
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (!origin) {
    next();
    return;
  }
  if (isOriginTrustedForRequest(origin, req)) {
    cors({
      origin,
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'X-Session-Token'],
    })(req, res, next);
    return;
  }
  if (req.method === 'OPTIONS') {
    res.status(403).json({ error: '跨域来源未授权', code: 'CORS_ORIGIN_DENIED' });
    return;
  }
  next();
});

// Baseline HTTP security headers
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; frame-src 'self' blob:; object-src 'none'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'"
  );
  if (isSecureRequest(req)) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
});

app.use(express.json({ limit: '25mb' }));

// Strict anti-cache headers on ALL /api/* responses to prevent proxy/CDN/browser shared caching of personal or auth data
app.use('/api', (_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.setHeader('Vary', 'Cookie, Authorization');
  next();
});

// CSRF protection for state-changing /api/* requests
app.use('/api', (req, res, next) => {
  const method = req.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    next();
    return;
  }

  const secFetchSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
  if (secFetchSite === 'cross-site') {
    logSecurityAudit({
      eventType: 'permission.denied',
      ipAddress: getClientIp(req),
      userAgent: getClientUserAgent(req),
      status: 'denied',
      detail: { reason: 'csrf_sec_fetch_site', secFetchSite, method, path: req.originalUrl },
    });
    res.status(403).json({ error: '检测到跨站请求来源异常，已拦截 (CSRF)', code: 'CSRF_BLOCKED' });
    return;
  }

  const origin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
  const referer = typeof req.headers.referer === 'string' ? req.headers.referer.trim() : '';
  const sourceHeader = origin || referer;
  if (sourceHeader && !isOriginTrustedForRequest(sourceHeader, req)) {
    logSecurityAudit({
      eventType: 'permission.denied',
      ipAddress: getClientIp(req),
      userAgent: getClientUserAgent(req),
      status: 'denied',
      detail: { reason: 'csrf_origin_mismatch', method, path: req.originalUrl },
    });
    res.status(403).json({ error: '检测到跨站请求来源异常，已拦截 (CSRF)', code: 'CSRF_BLOCKED' });
    return;
  }

  next();
});

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, service: 'ExamCraft Final Review Server', time: new Date().toISOString() });
});

app.use('/api/auth', authRoutes);
app.use('/api', authMiddleware);

app.use('/api/settings', settingsRoutes);
app.use('/api/courses', coursesRoutes);
app.use('/api/materials', materialsRoutes);
app.use('/api/chapters', chaptersRoutes);
app.use('/api/questions', questionsRoutes);
app.use('/api/exams', examsRoutes);
app.use('/api/analytics', analyticsRoutes);
app.use('/api/kp-engine', kpEngineRoutes);
app.use('/api/specialties', specialtiesRoutes);
app.use('/api/hub', studyHubRoutes);
app.use('/api/ai-usage', aiUsageRoutes);
app.use('/api/question-ai', questionAiRoutes);
app.use('/api/media', mediaRoutes);
app.use('/api/ai-agent', aiAgentRoutes);
app.use('/api/question-import', questionImportRoutes);
app.use('/api/handwriting', handwritingRoutes);
app.use('/api/personal-notes', personalNotesRoutes);
app.use('/api/comments', commentsRoutes);
app.use('/api/notifications', notificationsRoutes);

// Serve built frontend in production
const distDir = path.resolve(process.cwd(), 'dist');
if (process.env.NODE_ENV === 'production' && fs.existsSync(distDir)) {
  app.use(
    express.static(distDir, {
      maxAge: '7d',
      setHeaders: (res, filePath) => {
        if (filePath.endsWith('.html')) {
          res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        } else if (/(?:favicon\.(?:ico|svg)|favicon-\d+x\d+\.png|apple-touch-icon\.png|icon-\d+\.png|site\.webmanifest)$/i.test(filePath)) {
          res.setHeader('Cache-Control', 'public, max-age=3600, must-revalidate');
        }
      },
    })
  );
  app.get('/{*splat}', (_req, res) => {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.sendFile(path.join(distDir, 'index.html'));
  });
}

app.use((err: Error, req: express.Request, res: express.Response, _next: express.NextFunction) => {
  if (err instanceof HttpError) {
    if (err.statusCode === 403) {
      logSecurityAudit({
        eventType: 'permission.denied',
        actorUserId: req.user?.id || null,
        actorUsername: req.user?.username || '',
        ipAddress: getClientIp(req),
        userAgent: getClientUserAgent(req),
        status: 'denied',
        detail: { code: err.code, method: req.method, path: req.originalUrl },
      });
    }
    res.status(err.statusCode).json({ error: err.message, code: err.code, authRequired: err.statusCode === 401 });
    return;
  }
  if (err instanceof AiQuotaExceededError) {
    res.status(429).json({ error: err.message, code: err.code });
    return;
  }
  console.error('[Server Error]', err.message);
  const safeMessage =
    process.env.NODE_ENV === 'production' ? '服务器内部错误，请稍后重试' : err.message || '服务器内部错误';
  res.status(500).json({ error: safeMessage });
});

app.listen(PORT, HOST, () => {
  console.log(`\n🚀 ExamCraft 期末复习系统已启动: http://${HOST}:${PORT}`);
  if (process.env.ADMIN_PASSWORD || process.env.ACCESS_PASSWORD) {
    console.log(`🔒 管理员安全认证配置已就绪`);
  }
  resumePendingOcrJobs();
  startExamGradingRecoveryScheduler();
  recoverInterruptedBatchFillJobs();
  recoverInterruptedImportJobs();
});
