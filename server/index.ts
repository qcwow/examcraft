import express from 'express';
import cors from 'cors';
import path from 'node:path';
import fs from 'node:fs';
import authRoutes from './routes/auth.ts';
import { authMiddleware } from './shared/authContext.ts';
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
import { aiAgentRoutes } from './modules/ai-agent/index.ts';
import { resumePendingOcrJobs } from './services/ocr.ts';
import { AiQuotaExceededError } from './services/aiMetering.ts';
import { HttpError } from './services/permissions.ts';

const app = express();
const PORT = Number(process.env.PORT) || 3001;
const HOST = process.env.HOST || (process.env.NODE_ENV === 'production' ? '0.0.0.0' : '127.0.0.1');

app.use(cors());
app.use(express.json({ limit: '25mb' }));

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
app.use('/api/ai-agent', aiAgentRoutes);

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

app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  if (err instanceof HttpError) {
    res.status(err.statusCode).json({ error: err.message, code: err.code, authRequired: err.statusCode === 401 });
    return;
  }
  if (err instanceof AiQuotaExceededError) {
    res.status(429).json({ error: err.message, code: err.code });
    return;
  }
  console.error('[Server Error]', err);
  res.status(500).json({ error: err.message || '服务器内部错误' });
});

app.listen(PORT, HOST, () => {
  console.log(`\n🚀 ExamCraft 期末复习系统已启动: http://${HOST}:${PORT}`);
  if (process.env.ACCESS_PASSWORD) {
    console.log(`🔒 公网访问密码保护已启用`);
  }
  resumePendingOcrJobs();
  startExamGradingRecoveryScheduler();
});
