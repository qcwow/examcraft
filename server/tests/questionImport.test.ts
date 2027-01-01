import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after, before, describe } from 'node:test';
import zlib from 'node:zlib';
import express from 'express';
import JSZip from 'jszip';

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'examcraft-qimport-'));
process.env.EXAMCRAFT_DATA_DIR = TEST_DATA_DIR;
process.env.ADMIN_PASSWORD = 'AdminImportTest123!';

const { db, nowIso, uid } = await import('../db.ts');
const { HttpError } = await import('../services/permissions.ts');
const { authMiddleware } = await import('../shared/authContext.ts');
const authRoutes = (await import('../routes/auth.ts')).default;
const coursesRoutes = (await import('../routes/courses.ts')).default;
const mediaRoutes = (await import('../routes/media.ts')).default;
const { questionRoutes } = await import('../modules/question/index.ts');
const {
  questionImportRoutes,
  parseImportFile,
  recoverInterruptedImportJobs,
  segmentExamTextDeterministically,
  checkQuestionNumberContinuity,
  compareAnswersWithOptionMapping,
  crossValidateExtractedQuestion,
} = await import('../modules/question-import/index.ts');
const {
  serializeImportDraftPayload,
  applyQuestionTypeChangeToDraft,
  saveLocalImportDraft,
  loadLocalImportDraft,
  clearLocalImportDraft,
  clearAllLocalImportDraftsForUser,
  mergeImportDraftThreeWay,
} = await import('../../src/features/question-import/utils/draftSerializer.ts');
const { reconcileServerItemWithDraft } = await import(
  '../../src/features/question-import/hooks/useImportDraftStore.ts'
);
const { updateAdminProviderConfig } = await import('../infrastructure/ai/providerConfig.ts');
const { computeStemHash } = await import('../services/bankHealth.ts');

let server: http.Server | undefined;
let mockAiServer: http.Server | undefined;
let baseUrl = '';
let mockAiUrl = '';
let mockAiCalls = 0;
const capturedGeminiRequests: Array<{ url: string; body: Record<string, unknown> }> = [];
let mockVisionResponseOverride: ((reqBody: Record<string, unknown>, rawBody: string) => unknown | null) | null = null;

/** Build a genuine W×H RGB PNG image using Node built-in zlib so image dimension & crop tools work cleanly. */
function buildRealSolidPng(width: number, height: number): Buffer {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Buffer): number => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer): Buffer => {
    const typeBuf = Buffer.from(type, 'ascii');
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const rowSize = 1 + width * 3;
  const raw = Buffer.alloc(rowSize * height);
  for (let y = 0; y < height; y++) {
    raw[y * rowSize] = 0; // filter None
    for (let x = 0; x < width; x++) {
      const idx = y * rowSize + 1 + x * 3;
      raw[idx] = (x + y) & 0xff;
      raw[idx + 1] = 180;
      raw[idx + 2] = 230;
    }
  }
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

let adminToken = '';
let adminId = '';
let studentAToken = '';
let studentAId = '';
let studentBToken = '';
let studentBId = '';

let courseSchoolAId = '';
let courseSchoolBId = '';
let chapterNetId = '';
let kpSubnetId = '';
let kpTcpId = '';
let existingPublicQId = '';

// Real >500-byte valid PNG buffer (padded with valid tEXt metadata chunk so mediaExtractor >400B decorative filter keeps it)
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const TINY_PNG_BUF = Buffer.concat([
  Buffer.from(TINY_PNG_BASE64, 'base64'),
  Buffer.alloc(512, 0),
]);

/** Build a minimal valid PDF 1.4 containing real extractable text */
function buildMinimalTextPdf(lines: string[]): Buffer {
  const escaped = lines.map((l) => l.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)'));
  const contentLines = ['BT', '/F1 12 Tf', '50 740 Td', '16 TL'];
  escaped.forEach((line, idx) => {
    contentLines.push(idx === 0 ? `(${line}) Tj` : `T* (${line}) Tj`);
  });
  contentLines.push('ET');
  const stream = contentLines.join('\n');

  const objects: string[] = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n',
    `4 0 obj\n<< /Length ${Buffer.byteLength(stream, 'utf8')} >>\nstream\n${stream}\nendstream\nendobj\n`,
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
  ];

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, 'utf8'));
    pdf += obj;
  }
  const xrefPos = Buffer.byteLength(pdf, 'utf8');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(pdf, 'utf8');
}

/** Build a real DOCX archive with embedded image + question paragraph + table */
async function buildMinimalDocx(): Promise<Buffer> {
  const zip = new JSZip();
  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="png" ContentType="image/png"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`
  );
  zip.file(
    '_rels/.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`
  );
  zip.file(
    'word/_rels/document.xml.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdImg1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image1.png"/>
</Relationships>`
  );
  zip.file(
    'word/document.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <w:body>
    <w:p><w:r><w:t>1. TCP 建立连接需要经过几次握手？（ ）</w:t></w:r></w:p>
    <w:p><w:r><a:blip r:embed="rIdImg1"/></w:r></w:p>
    <w:p><w:r><w:t>A. 二次  B. 三次  C. 四次  D. 五次</w:t></w:r></w:p>
    <w:p><w:r><w:t>答案：B</w:t></w:r></w:p>
    <w:p><w:r><w:t>解析：TCP 建立连接采用三次握手，释放连接采用四次挥手。</w:t></w:r></w:p>
    <w:tbl>
      <w:tr><w:tc><w:p><w:r><w:t>目的网络</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>下一跳</w:t></w:r></w:p></w:tc></w:tr>
      <w:tr><w:tc><w:p><w:r><w:t>192.168.1.0/24</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>R1</w:t></w:r></w:p></w:tc></w:tr>
    </w:tbl>
  </w:body>
</w:document>`
  );
  zip.file('word/media/image1.png', TINY_PNG_BUF);
  return zip.generateAsync({ type: 'nodebuffer' });
}

/** Build a real PPTX archive with 1 slide + embedded image */
async function buildMinimalPptx(): Promise<Buffer> {
  const zip = new JSZip();
  zip.file(
    'ppt/slides/_rels/slide1.xml.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdSlideImg1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image1.png"/>
</Relationships>`
  );
  zip.file(
    'ppt/slides/slide1.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld><p:spTree><p:sp><p:txBody>
    <a:p><a:r><a:t>1. HTTP 协议默认使用的传输层端口号是？</a:t></a:r></a:p>
    <a:p><a:r><a:t>A. 21  B. 25  C. 80  D. 443</a:t></a:r></a:p>
    <a:p><a:r><a:t>答案：C</a:t></a:r></a:p>
  </p:txBody></p:sp><p:pic><p:blipFill><a:blip r:embed="rIdSlideImg1"/></p:blipFill></p:pic></p:spTree></p:cSld>
</p:sld>`
  );
  zip.file('ppt/media/image1.png', TINY_PNG_BUF);
  return zip.generateAsync({ type: 'nodebuffer' });
}

/** Build a real OOXML XLSX workbook (zero external Excel dependency!) */
async function buildMinimalXlsx(): Promise<Buffer> {
  const zip = new JSZip();
  const strings = [
    '题型',
    '题干',
    '选项A',
    '选项B',
    '选项C',
    '选项D',
    '答案',
    '解析',
    '难度',
    '单选题',
    'DNS 协议默认使用的端口号是？',
    '23',
    '53',
    '80',
    '110',
    'B',
    'DNS 使用 UDP/TCP 53 端口。',
    'easy',
  ];
  const siXml = strings.map((s) => `<si><t>${s}</t></si>`).join('');
  zip.file(
    'xl/sharedStrings.xml',
    `<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${siXml}</sst>`
  );
  zip.file(
    'xl/worksheets/sheet1.xml',
    `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
      <row r="1">
        <c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c>
        <c r="D1" t="s"><v>3</v></c><c r="E1" t="s"><v>4</v></c><c r="F1" t="s"><v>5</v></c>
        <c r="G1" t="s"><v>6</v></c><c r="H1" t="s"><v>7</v></c><c r="I1" t="s"><v>8</v></c>
      </row>
      <row r="2">
        <c r="A2" t="s"><v>9</v></c><c r="B2" t="s"><v>10</v></c><c r="C2" t="s"><v>11</v></c>
        <c r="D2" t="s"><v>12</v></c><c r="E2" t="s"><v>13</v></c><c r="F2" t="s"><v>14</v></c>
        <c r="G2" t="s"><v>15</v></c><c r="H2" t="s"><v>16</v></c><c r="I2" t="s"><v>17</v></c>
      </row>
    </sheetData></worksheet>`
  );
  return zip.generateAsync({ type: 'nodebuffer' });
}

async function apiReq(
  method: string,
  route: string,
  options?: { token?: string; body?: unknown; formData?: FormData }
): Promise<{ status: number; json: Record<string, unknown> }> {
  const headers: Record<string, string> = {};
  if (options?.token) headers.Authorization = `Bearer ${options.token}`;
  let fetchBody: string | FormData | undefined;
  if (options?.formData) {
    fetchBody = options.formData;
  } else if (options?.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    fetchBody = JSON.stringify(options.body);
  }
  const res = await fetch(`${baseUrl}${route}`, { method, headers, body: fetchBody });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json };
}

async function waitForJobSettled(jobId: string, token: string, maxMs = 15000): Promise<Record<string, unknown>> {
  const start = Date.now();
  while (Date.now() - start < maxMs) {
    const res = await apiReq('GET', `/api/question-import/jobs/${jobId}`, { token });
    assert.equal(res.status, 200);
    const job = res.json.job as Record<string, unknown>;
    if (!['queued', 'parsing'].includes(String(job.status))) {
      return res.json;
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Timed out waiting for import job ${jobId}`);
}

before(async () => {
  // Deterministic local mock AI server handling DeepSeek (OpenAI format) & Gemini (generateContent format)
  await new Promise<void>((resolve) => {
    mockAiServer = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        mockAiCalls += 1;
        const isGemini = (req.url || '').includes('generateContent');
        let parsedBody: Record<string, unknown> = {};
        try {
          parsedBody = JSON.parse(body) as Record<string, unknown>;
        } catch {
          parsedBody = {};
        }
        if (isGemini) {
          capturedGeminiRequests.push({ url: req.url || '', body: parsedBody });
        }

        const override = mockVisionResponseOverride ? mockVisionResponseOverride(parsedBody, body) : null;
        const isDualVerify = body.includes('独立求解') || body.includes('交叉复核');
        const isComplete = body.includes('补全解析') || body.includes('scoringRubric');

        const jsonContent = override
          ? JSON.stringify(override)
          : isDualVerify
          ? JSON.stringify({
              answer: 'B',
              reasoning: '独立复核确认：/27 有 5 位主机位，可用主机数 2^5 - 2 = 30，答案 B 正确。',
            })
          : isComplete
            ? JSON.stringify({
                answer: 'B',
                explanation: 'AI 补全详细解析：依据网络层子网掩码规则逐步推导可得答案 B。',
                scoringRubric: ['写出掩码位数(2分)', '算出可用主机数(3分)'],
                commonMistakes: '忽略减去网络地址和广播地址 2 个保留地址。',
                confidence: 0.91,
              })
            : JSON.stringify({
                questions: [
                  {
                    rawNumber: '1',
                    type: 'single_choice',
                    stem: 'Mock AI 识别出的图片题目：TCP 窗口字段用于实现？',
                    options: ['A. 差错校验', 'B. 流量控制', 'C. 路由选择', 'D. 域名解析'],
                    answer: 'B',
                    explanation: 'TCP 接收窗口用于流量控制。',
                    difficulty: 'medium',
                    kpHints: ['TCP 流量控制'],
                  },
                ],
              });

        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (isGemini) {
          res.end(
            JSON.stringify({
              candidates: [{ content: { role: 'model', parts: [{ text: jsonContent }] }, finishReason: 'STOP' }],
              usageMetadata: { promptTokenCount: 160, candidatesTokenCount: 90, totalTokenCount: 250 },
            })
          );
        } else {
          res.end(
            JSON.stringify({
              id: `chatcmpl-import-${mockAiCalls}`,
              object: 'chat.completion',
              model: 'deepseek-chat',
              choices: [{ index: 0, message: { role: 'assistant', content: jsonContent }, finish_reason: 'stop' }],
              usage: {
                prompt_tokens: 200,
                completion_tokens: 110,
                total_tokens: 310,
                prompt_cache_hit_tokens: 20,
                prompt_cache_miss_tokens: 180,
              },
            })
          );
        }
      });
    });
    mockAiServer.listen(0, '127.0.0.1', () => {
      const addr = mockAiServer?.address();
      if (addr && typeof addr === 'object') mockAiUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });

  // Configure DeepSeek + Gemini via official encrypted provider config API
  updateAdminProviderConfig('deepseek', {
    enabled: true,
    apiBaseUrl: `${mockAiUrl}/v1`,
    apiKey: 'sk-test-import-deepseek',
    defaultModel: 'deepseek-chat',
    availableModels: ['deepseek-chat'],
    studentAllowedModels: ['deepseek-chat'],
  });
  updateAdminProviderConfig('gemini', {
    enabled: true,
    apiBaseUrl: `${mockAiUrl}/v1beta`,
    apiKey: 'AIzaTestImportGeminiKey',
    defaultModel: 'gemini-2.5-flash',
    availableModels: ['gemini-2.5-flash'],
    studentAllowedModels: ['gemini-2.5-flash'],
  });

  const app = express();
  app.use(express.json({ limit: '15mb' }));
  app.use('/api/auth', authRoutes);
  app.use('/api', authMiddleware);
  app.use('/api/courses', coursesRoutes);
  app.use('/api/media', mediaRoutes);
  app.use('/api/questions', questionRoutes);
  app.use('/api/question-import', questionImportRoutes);
  app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (err instanceof HttpError) {
      res.status(err.statusCode).json({ error: err.message, code: err.code });
      return;
    }
    res.status(500).json({ error: err.message });
  });

  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const addr = server?.address();
      if (addr && typeof addr === 'object') baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });

  // Login admin and create 2 students
  const adminLogin = await apiReq('POST', '/api/auth/login', {
    body: { username: 'admin', password: 'AdminImportTest123!' },
  });
  assert.equal(adminLogin.status, 200);
  adminToken = String(adminLogin.json.token);
  adminId = String((adminLogin.json.user as Record<string, unknown>).id);

  const createA = await apiReq('POST', '/api/auth/users', {
    token: adminToken,
    body: { username: 'import_stu_a', displayName: '录题学生A', password: 'StuPasswordA123!', role: 'student' },
  });
  assert.equal(createA.status, 201);
  studentAId = String(createA.json.id);

  const createB = await apiReq('POST', '/api/auth/users', {
    token: adminToken,
    body: { username: 'import_stu_b', displayName: '复习学生B', password: 'StuPasswordB123!', role: 'student' },
  });
  assert.equal(createB.status, 201);
  studentBId = String(createB.json.id);

  const loginA = await apiReq('POST', '/api/auth/login', {
    body: { username: 'import_stu_a', password: 'StuPasswordA123!' },
  });
  studentAToken = String(loginA.json.token);

  const loginB = await apiReq('POST', '/api/auth/login', {
    body: { username: 'import_stu_b', password: 'StuPasswordB123!' },
  });
  studentBToken = String(loginB.json.token);

  // Seed 2 same-name courses from DIFFERENT schools to prove strict school/course isolation
  const now = nowIso();
  const cA = await apiReq('POST', '/api/courses', {
    token: adminToken,
    body: { name: '网络及其计算', shortName: '计网A校', schoolName: 'A大学', textbookName: '谢希仁第8版', visibility: 'public' },
  });
  assert.equal(cA.status, 201);
  courseSchoolAId = String(cA.json.id);

  const cB = await apiReq('POST', '/api/courses', {
    token: adminToken,
    body: { name: '网络及其计算', shortName: '计网B校', schoolName: 'B大学', textbookName: '自顶向下第8版', visibility: 'public' },
  });
  assert.equal(cB.status, 201);
  courseSchoolBId = String(cB.json.id);

  await apiReq('POST', `/api/courses/${courseSchoolAId}/shelf/join`, { token: studentAToken });
  await apiReq('POST', `/api/courses/${courseSchoolAId}/shelf/join`, { token: studentBToken });

  chapterNetId = uid();
  kpSubnetId = uid();
  kpTcpId = uid();
  existingPublicQId = uid();

  db.prepare(`
    INSERT INTO chapters (id, course_id, idx, title, content, updated_at)
    VALUES (?, ?, 4, '第4章 网络层', 'IP地址与子网划分', ?)
  `).run(chapterNetId, courseSchoolAId, now);

  db.prepare(`
    INSERT INTO knowledge_points (id, course_id, chapter_id, name, aliases_json, importance, scope_status, created_at)
    VALUES (?, ?, ?, '子网划分与CIDR', '["子网掩码","CIDR","可用主机数"]', 'high', 'must', ?),
           (?, ?, ?, 'TCP拥塞控制与滑动窗口', '["TCP","滑动窗口","流量控制","三次握手"]', 'high', 'must', ?)
  `).run(kpSubnetId, courseSchoolAId, chapterNetId, now, kpTcpId, courseSchoolAId, chapterNetId, now);

  // Seed 1 existing public question to test exact_duplicate, numeric_variant, and answer_conflict
  const existingStem = '某网络地址为 192.168.10.0/24，若要划分为 4 个等长子网，每个子网最多有多少台可用主机？';
  db.prepare(`
    INSERT INTO questions (
      id, course_id, chapter_id, type, stem, options_json, answer, explanation,
      difficulty, source, is_ai_generated, visibility, quality_status, verified_status,
      stem_hash, created_at
    ) VALUES (?, ?, ?, 'single_choice', ?, ?, 'B', '每个子网 /26，可用主机数为 2^6 - 2 = 62。',
      'medium', 'extracted_past_exam', 0, 'public', 'human_verified', 'human_verified', ?, ?)
  `).run(
    existingPublicQId,
    courseSchoolAId,
    chapterNetId,
    existingStem,
    JSON.stringify(['A. 30', 'B. 62', 'C. 64', 'D. 126']),
    computeStemHash(existingStem),
    now
  );
});

after(async () => {
  await new Promise<void>((resolve) => {
    if (server) server.close(() => resolve());
    else resolve();
  });
  await new Promise<void>((resolve) => {
    if (mockAiServer) mockAiServer.close(() => resolve());
    else resolve();
  });
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

describe('Smart Question Import Center: Multi-Format Parsing', () => {
  test('1. Parses Text PDF, DOCX (with image & table), PPTX, XLSX, CSV, HTML, RTF, LaTeX, JSON, ZIP (safe + Zip-Slip rejection), and legacy .ppt/.xls errors', async () => {
    const tmpDir = path.join(TEST_DATA_DIR, 'format-fixtures');
    fs.mkdirSync(tmpDir, { recursive: true });

    // A) Minimal Text PDF
    const pdfPath = path.join(tmpDir, 'exam2025.pdf');
    fs.writeFileSync(
      pdfPath,
      buildMinimalTextPdf([
        '1. Which layer performs IP routing?',
        'A. Physical  B. Data Link  C. Network  D. Transport',
        'Answer: C',
      ])
    );
    const pdfRes = await parseImportFile({
      filePath: pdfPath,
      originalName: 'exam2025.pdf',
      courseId: courseSchoolAId,
      jobId: 'job-fmt-pdf',
      ownerUserId: studentAId,
    });
    assert.equal(pdfRes.parseStatus, 'parsed');
    assert.match(pdfRes.parseEngine, /unpdf|pdf/i);
    assert.match(pdfRes.extractedText, /IP routing/);

    // B) DOCX with embedded PNG + routing table
    const docxPath = path.join(tmpDir, 'net.docx');
    fs.writeFileSync(docxPath, await buildMinimalDocx());
    const docxRes = await parseImportFile({
      filePath: docxPath,
      originalName: 'net.docx',
      courseId: courseSchoolAId,
      jobId: 'job-fmt-docx',
      ownerUserId: studentAId,
    });
    assert.equal(docxRes.parseStatus, 'parsed');
    assert.match(docxRes.parseEngine, /mammoth|docx/i);
    assert.match(docxRes.extractedText, /三次握手/);
    assert.match(docxRes.extractedText, /192\.168\.1\.0\/24/);
    assert.ok(docxRes.media.length >= 1, 'DOCX embedded PNG should be extracted into media');

    // C) PPTX with slide text + embedded PNG
    const pptxPath = path.join(tmpDir, 'slides.pptx');
    fs.writeFileSync(pptxPath, await buildMinimalPptx());
    const pptxRes = await parseImportFile({
      filePath: pptxPath,
      originalName: 'slides.pptx',
      courseId: courseSchoolAId,
      jobId: 'job-fmt-pptx',
      ownerUserId: studentAId,
    });
    assert.equal(pptxRes.parseStatus, 'parsed');
    assert.match(pptxRes.parseEngine, /pptx/i);
    assert.match(pptxRes.extractedText, /HTTP 协议/);
    assert.ok(pptxRes.media.length >= 1, 'PPTX embedded PNG should be extracted');

    // D) XLSX OOXML zero-dependency parser + auto column mapping
    const xlsxPath = path.join(tmpDir, 'bank.xlsx');
    fs.writeFileSync(xlsxPath, await buildMinimalXlsx());
    const xlsxRes = await parseImportFile({
      filePath: xlsxPath,
      originalName: 'bank.xlsx',
      courseId: courseSchoolAId,
      jobId: 'job-fmt-xlsx',
      ownerUserId: studentAId,
    });
    assert.equal(xlsxRes.parseStatus, 'parsed');
    assert.match(xlsxRes.parseEngine, /xlsx|ooxml/i);
    assert.equal(xlsxRes.directQuestions?.length, 1);
    assert.match(xlsxRes.directQuestions![0].stem, /DNS 协议/);
    assert.equal(xlsxRes.directQuestions![0].answer, 'B');
    assert.equal(xlsxRes.tabular?.suggestedMapping.stem, '题干');

    // E) CSV structured bank
    const csvPath = path.join(tmpDir, 'bank.csv');
    fs.writeFileSync(
      csvPath,
      '题型,题干,选项A,选项B,选项C,选项D,答案,解析,难度\n单选题,"ARP 协议的作用是？","IP到MAC","MAC到IP","域名到IP","端口到进程",A,"ARP完成IP地址到MAC地址解析",easy\n',
      'utf8'
    );
    const csvRes = await parseImportFile({
      filePath: csvPath,
      originalName: 'bank.csv',
      courseId: courseSchoolAId,
      jobId: 'job-fmt-csv',
      ownerUserId: studentAId,
    });
    assert.equal(csvRes.parseStatus, 'parsed');
    assert.equal(csvRes.directQuestions?.length, 1);
    assert.equal(csvRes.directQuestions![0].answer, 'A');

    // F) HTML, RTF, LaTeX, JSON
    const htmlPath = path.join(tmpDir, 'paper.html');
    fs.writeFileSync(htmlPath, '<html><body><p>1. OSPF 使用的算法是？</p><p>A. 距离向量 B. 链路状态</p><p>答案：B</p></body></html>');
    const htmlRes = await parseImportFile({
      filePath: htmlPath,
      originalName: 'paper.html',
      courseId: courseSchoolAId,
      jobId: 'job-fmt-html',
      ownerUserId: studentAId,
    });
    assert.equal(htmlRes.parseStatus, 'parsed');
    assert.match(htmlRes.extractedText, /OSPF/);

    const rtfPath = path.join(tmpDir, 'note.rtf');
    fs.writeFileSync(rtfPath, '{\\rtf1\\ansi 1. UDP is connectionless.\\par Answer: True}');
    const rtfRes = await parseImportFile({
      filePath: rtfPath,
      originalName: 'note.rtf',
      courseId: courseSchoolAId,
      jobId: 'job-fmt-rtf',
      ownerUserId: studentAId,
    });
    assert.equal(rtfRes.parseStatus, 'parsed');
    assert.match(rtfRes.extractedText, /UDP is connectionless/);

    const texPath = path.join(tmpDir, 'math.tex');
    fs.writeFileSync(texPath, '1. 计算信道容量 $C = B \\log_2(1 + S/N)$，已知 $B=3kHz, S/N=1023$。\n答案：30 kbps');
    const texRes = await parseImportFile({
      filePath: texPath,
      originalName: 'math.tex',
      courseId: courseSchoolAId,
      jobId: 'job-fmt-tex',
      ownerUserId: studentAId,
    });
    assert.equal(texRes.parseStatus, 'parsed');
    assert.match(texRes.extractedText, /\\log_2/);

    const jsonPath = path.join(tmpDir, 'bank.json');
    fs.writeFileSync(
      jsonPath,
      JSON.stringify([
        {
          type: 'single_choice',
          stem: 'ICMP 协议工作在哪一层？',
          options: ['A. 数据链路层', 'B. 网络层', 'C. 运输层', 'D. 应用层'],
          answer: 'B',
          explanation: 'ICMP 是网络层差错报告协议。',
        },
      ])
    );
    const jsonRes = await parseImportFile({
      filePath: jsonPath,
      originalName: 'bank.json',
      courseId: courseSchoolAId,
      jobId: 'job-fmt-json',
      ownerUserId: studentAId,
    });
    assert.equal(jsonRes.parseStatus, 'parsed');
    assert.equal(jsonRes.directQuestions?.length, 1);

    // G) Valid ZIP archive + Zip-Slip rejection
    const validZip = new JSZip();
    validZip.file('part1.txt', '1. RIP 最大跳数是？\nA. 14 B. 15 C. 16 D. 32\n答案：B');
    validZip.file('part2.json', JSON.stringify([{ type: 'true_false', stem: 'TCP 提供可靠字节流服务。', answer: '正确' }]));
    const validZipPath = path.join(tmpDir, 'bundle.zip');
    fs.writeFileSync(validZipPath, await validZip.generateAsync({ type: 'nodebuffer' }));
    const zipRes = await parseImportFile({
      filePath: validZipPath,
      originalName: 'bundle.zip',
      courseId: courseSchoolAId,
      jobId: 'job-fmt-zip',
      ownerUserId: studentAId,
    });
    assert.equal(zipRes.parseStatus, 'parsed');
    assert.match(zipRes.extractedText, /RIP 最大跳数/);
    assert.equal(zipRes.directQuestions?.length, 1);

    const evilZip = new JSZip();
    evilZip.file('aa/bb/evil.txt', 'pwned');
    const rawZipBuf = await evilZip.generateAsync({ type: 'nodebuffer' });
    // Patch entry path bytes in-place to real Zip-Slip traversal (`../../evil.txt`, same length)
    const zipSlipBuf = Buffer.from(rawZipBuf.toString('latin1').replaceAll('aa/bb/evil.txt', '../../evil.txt'), 'latin1');
    const evilZipPath = path.join(tmpDir, 'zipslip.zip');
    fs.writeFileSync(evilZipPath, zipSlipBuf);
    const evilZipRes = await parseImportFile({
      filePath: evilZipPath,
      originalName: 'zipslip.zip',
      courseId: courseSchoolAId,
      jobId: 'job-fmt-evilzip',
      ownerUserId: studentAId,
    });
    assert.equal(evilZipRes.parseStatus, 'failed');
    assert.match(evilZipRes.errorMessage || '', /非法路径/);

    // H) Legacy .xls returns clear actionable conversion hint (never crashes silently)
    const xlsPath = path.join(tmpDir, 'old.xls');
    fs.writeFileSync(xlsPath, Buffer.from([0xd0, 0xcf, 0x11, 0xe0]));
    const xlsRes = await parseImportFile({
      filePath: xlsPath,
      originalName: 'old.xls',
      courseId: courseSchoolAId,
      jobId: 'job-fmt-xls',
      ownerUserId: studentAId,
    });
    assert.equal(xlsRes.parseStatus, 'failed');
    assert.match(xlsRes.errorMessage || '', /xlsx|csv/i);
  });
});

describe('Smart Question Import Center: Complete 100-Question Extraction, Continuity & Domain Fidelity', () => {
  test('2. Extracts 99/100 questions with ZERO 15-question cap, detects missing #57, and pairs trailing answers', () => {
    const lines: string[] = ['一、单项选择题'];
    const answerPairs: string[] = [];
    const letters = ['A', 'B', 'C', 'D'];
    for (let i = 1; i <= 100; i++) {
      if (i === 57) continue; // Deliberate missing number to verify continuity checker!
      lines.push(`${i}. 计算机网络第 ${i} 题：若数据包长度为 ${1000 + i} 字节，其传输协议特征为？`);
      lines.push(`A. 选项A-${i}  B. 选项B-${i}  C. 选项C-${i}  D. 选项D-${i}`);
      answerPairs.push(`${i}.${letters[i % 4]}`);
    }
    lines.push('\n参考答案\n' + answerPairs.join(' '));

    const extracted = segmentExamTextDeterministically({ rawText: lines.join('\n') });
    assert.equal(extracted.length, 99, 'Must extract all 99 questions without any 15-question cap');
    assert.equal(extracted[0].answer, 'B'); // 1 % 4 = 1 -> B
    assert.equal(extracted[extracted.length - 1].rawNumber, '100');
    assert.equal(extracted[extracted.length - 1].answer, 'A'); // 100 % 4 = 0 -> A

    const continuity = checkQuestionNumberContinuity(
      extracted.map((q) => ({ rawNumber: q.rawNumber, sectionTitle: q.sectionTitle }))
    );
    assert.ok(continuity.missingNumbers.some((m) => m.endsWith('57')), `Expected missing #57, got ${JSON.stringify(continuity.missingNumbers)}`);
  });

  test('3. Pairs separate paper + separate answer file via multipart upload & warns on SHA-256 duplicate file', async () => {
    const paperText = [
      '一、选择题',
      '1. TCP 报文首部中用于表示确认号有效的标志位是？',
      'A. SYN  B. ACK  C. FIN  D. RST',
      '2. UDP 首部固定长度为多少字节？',
      'A. 4  B. 8  C. 16  D. 20',
    ].join('\n');
    const answerText = '1. B\n2. B';

    const fd1 = new FormData();
    fd1.append('courseId', courseSchoolAId);
    fd1.append('entryMode', 'file');
    fd1.append('sourceType', 'past_exam');
    fd1.append('examYear', '2025');
    fd1.append('paperName', '2025年计网期末A卷');
    fd1.append('paperVariant', 'A');
    fd1.append('hasSeparateAnswerFile', 'true');
    fd1.append('aiCompleteExplanation', 'false');
    fd1.append('paperFiles', new Blob([paperText], { type: 'text/plain' }), 'paper_2025A.txt');
    fd1.append('answerFiles', new Blob([answerText], { type: 'text/plain' }), 'answer_2025A.txt');

    const res1 = await apiReq('POST', '/api/question-import/jobs', { token: studentAToken, formData: fd1 });
    assert.equal(res1.status, 201);
    const job1 = res1.json.job as Record<string, unknown>;
    const detail1 = await waitForJobSettled(String(job1.id), studentAToken);
    const items1 = detail1.items as Array<Record<string, unknown>>;
    assert.equal(items1.length, 2);
    assert.equal(items1[0].answer, 'B');
    assert.equal(items1[0].answerSource, 'original_paper');
    assert.equal(items1[1].answer, 'B');

    // Re-uploading the exact same paper file should trigger SHA-256 duplicate file warning
    const fd2 = new FormData();
    fd2.append('courseId', courseSchoolAId);
    fd2.append('entryMode', 'file');
    fd2.append('aiCompleteExplanation', 'false');
    fd2.append('paperFiles', new Blob([paperText], { type: 'text/plain' }), 'paper_2025A_copy.txt');
    const res2 = await apiReq('POST', '/api/question-import/jobs', { token: studentAToken, formData: fd2 });
    assert.equal(res2.status, 201);
    const detail2 = await waitForJobSettled(String((res2.json.job as Record<string, unknown>).id), studentAToken);
    const logs2 = ((detail2.job as Record<string, unknown>).progress as { logs: string[] }).logs.join('\n');
    assert.match(logs2, /文件哈希去重提醒|重复/);
  });

  test('4. Preserves STL C++ indentation, material_analysis sub-questions, pasted screenshots, and BLOCKS missing-image questions from publishing', async () => {
    const pastedText = [
      '1. 阅读以下 STL C++ 代码，写出程序输出结果：',
      '```cpp',
      '#include <iostream>',
      '#include <vector>',
      'int main() {',
      '    std::vector<int> v = {1, 2, 3};',
      '    for (auto x : v) {',
      '        std::cout << x * 2 << " ";',
      '    }',
      '}',
      '```',
      '答案：2 4 6',
      '解析：遍历 vector 并将每个元素乘以 2 输出。',
      '',
      '2. 如图所示的网络拓扑中，主机 H1 向 H2 发送数据报，请根据下图计算最小发送时延。',
      '答案：0.8 ms',
      '解析：需结合拓扑链路带宽计算。',
      '',
      '3. 阅读下面材料并回答问题：某企业申请到一个 CIDR 地址块 202.118.4.0/22，现需分配给三个部门。',
      '(1) 该地址块一共包含多少个 IP 地址？',
      '(2) 请给出最大部门的掩码与广播地址。',
      '答案：(1) 1024 个 IP；(2) /23 掩码 255.255.254.0。',
    ].join('\n');

    const createRes = await apiReq('POST', '/api/question-import/jobs', {
      token: studentAToken,
      body: {
        courseId: courseSchoolAId,
        entryMode: 'text',
        sourceType: 'past_exam',
        examYear: '2026',
        paperName: '2026综合保真测试卷',
        aiCompleteExplanation: false,
        rawPastedText: pastedText,
      },
    });
    assert.equal(createRes.status, 201);
    const jobId = String((createRes.json.job as Record<string, unknown>).id);
    const detail = await waitForJobSettled(jobId, studentAToken);
    const items = detail.items as Array<Record<string, unknown>>;
    assert.equal(items.length, 3);

    // Verify STL indentation preserved
    assert.match(String(items[0].stem), /    std::vector<int> v = \{1, 2, 3\};/);
    assert.match(String(items[0].stem), /        std::cout << x \* 2/);

    // Verify diagram-dependent item flagged as needsImage & has missing-image issue
    const diagramItem = items[1];
    assert.equal(diagramItem.needsImage, true);
    assert.ok((diagramItem.issues as string[]).some((s) => s.includes('图')));

    // Verify sub-questions parsed on item 3
    const subQs = items[2].subQuestions as Array<Record<string, unknown>>;
    assert.ok(Array.isArray(subQs) && subQs.length >= 2, 'Material analysis item should preserve sub-questions');

    // Submit for admin review and verify admin publish BLOCKS diagramItem while publishing the other 2!
    const submitRes = await apiReq('POST', `/api/question-import/jobs/${jobId}/submit`, { token: studentAToken });
    assert.equal(submitRes.status, 200);

    const pubRes = await apiReq('POST', `/api/question-import/jobs/${jobId}/publish`, {
      token: adminToken,
      body: { publishMode: 'bank_only' },
    });
    assert.equal(pubRes.status, 200);
    assert.equal(pubRes.json.publishedCount, 2, 'Only the 2 complete items should publish');
    const blocked = pubRes.json.blockedItems as Array<{ itemId: string; reason: string }>;
    assert.equal(blocked.length, 1);
    assert.equal(blocked[0].itemId, diagramItem.id);
    assert.match(blocked[0].reason, /图/);

    // Now test pasted base64 screenshot upload (Ctrl+V flow) creates image media & attaches cleanly
    const screenshotRes = await apiReq('POST', '/api/question-import/jobs', {
      token: studentAToken,
      body: {
        courseId: courseSchoolAId,
        entryMode: 'image',
        aiCompleteExplanation: false,
        pastedImages: [{ name: 'topo_screenshot.png', dataUrl: `data:image/png;base64,${TINY_PNG_BASE64}` }],
      },
    });
    assert.equal(screenshotRes.status, 201);
    const shotDetail = await waitForJobSettled(String((screenshotRes.json.job as Record<string, unknown>).id), studentAToken);
    const shotFiles = shotDetail.files as Array<Record<string, unknown>>;
    assert.equal(shotFiles.length, 1);
    assert.equal(shotFiles[0].role, 'image');
  });
});

describe('Smart Question Import Center: Dedupe, Co-Construction Isolation, Publish & AI Metering', () => {
  test('5. Multi-layer dedupe (exact_duplicate reuse, numeric_variant distinct, answer_conflict block) + Isolation + Idempotent Publish + Exam Template + Cross-School Isolation', async () => {
    const dedupePaper = [
      // Exact duplicate of existingPublicQId -> should reuse existing question & append question_source_records!
      '1. 某网络地址为 192.168.10.0/24，若要划分为 4 个等长子网，每个子网最多有多少台可用主机？',
      'A. 30  B. 62  C. 64  D. 126',
      '答案：B',
      '解析：2^6 - 2 = 62。',
      '',
      // Numeric variant (192.168.20.0/24, 8 subnets -> 30 hosts) -> MUST NOT be exact_duplicate, publishes as NEW question!
      '2. 某网络地址为 192.168.20.0/24，若要划分为 8 个等长子网，每个子网最多有多少台可用主机？',
      'A. 14  B. 30  C. 62  D. 126',
      '答案：B',
      '解析：借 3 位，主机位 5 位，可用主机数 2^5 - 2 = 30。',
      '',
      // Answer conflict with existingPublicQId (same stem, wrong answer D) -> MUST block publish!
      '3. 某网络地址为 192.168.10.0/24，若要划分为 4 个等长子网，每个子网最多有多少台可用主机？',
      'A. 30  B. 62  C. 64  D. 126',
      '答案：D',
      '解析：争议答案。',
    ].join('\n');

    const createRes = await apiReq('POST', '/api/question-import/jobs', {
      token: studentAToken,
      body: {
        courseId: courseSchoolAId,
        entryMode: 'text',
        sourceType: 'past_exam',
        examYear: '2026',
        semester: '2026秋',
        paperName: '2026年计网真题去重与整卷测试',
        publishMode: 'bank_and_paper',
        aiCompleteExplanation: false,
        rawPastedText: dedupePaper,
      },
    });
    assert.equal(createRes.status, 201);
    const jobId = String((createRes.json.job as Record<string, unknown>).id);
    const detail = await waitForJobSettled(jobId, studentAToken);
    const items = detail.items as Array<Record<string, unknown>>;
    assert.equal(items.length, 3);

    assert.equal((items[0].duplicate as { kind: string }).kind, 'exact_duplicate');
    assert.equal((items[1].duplicate as { kind: string }).kind, 'variant');
    assert.equal((items[2].duplicate as { kind: string }).kind, 'answer_conflict');

    // Verify automatic KP recommendation matched 子网划分与CIDR
    const kpRecs = items[1].recommendedKps as Array<{ kpId: string }>;
    assert.ok(kpRecs.some((k) => k.kpId === kpSubnetId), 'Auto KP matching should recommend 子网划分与CIDR');

    // ISOLATION CHECK BEFORE ADMIN APPROVAL:
    // Student B CANNOT access Student A's staging job (403)
    const leakJobRes = await apiReq('GET', `/api/question-import/jobs/${jobId}`, { token: studentBToken });
    assert.equal(leakJobRes.status, 403);

    // Student B CANNOT see unpublished numeric_variant in public questions!
    const bankBefore = await apiReq('GET', `/api/questions/bank?courseId=${courseSchoolAId}&keyword=192.168.20.0`, {
      token: studentBToken,
    });
    assert.equal(bankBefore.status, 200);
    assert.equal((bankBefore.json.questions as unknown[]).length, 0, 'Unpublished staging items must NEVER leak to other students');

    // Student A submits for admin review
    const submitRes = await apiReq('POST', `/api/question-import/jobs/${jobId}/submit`, { token: studentAToken });
    assert.equal(submitRes.status, 200);

    // Admin sees it in review queue
    const queueRes = await apiReq('GET', '/api/question-import/admin/queue?status=submitted', { token: adminToken });
    assert.equal(queueRes.status, 200);
    assert.ok((queueRes.json.jobs as Array<{ id: string }>).some((j) => j.id === jobId));

    // Admin publishes!
    const pub1 = await apiReq('POST', `/api/question-import/jobs/${jobId}/publish`, {
      token: adminToken,
      body: { publishMode: 'bank_and_paper', reviewNote: '核对无误，放行真题与变式题' },
    });
    assert.equal(pub1.status, 200);
    assert.equal(pub1.json.publishedCount, 1, 'Item 2 (numeric_variant) publishes as 1 new question');
    assert.equal(pub1.json.reusedDuplicateCount, 1, 'Item 1 (exact_duplicate) reuses existing public question');
    assert.equal((pub1.json.blockedItems as unknown[]).length, 1, 'Item 3 (answer_conflict) is blocked');
    assert.ok(pub1.json.publishedTemplateId, 'bank_and_paper mode should restore shared exam_template');

    // Verify question_source_records recorded multi-year provenance for reused existingPublicQId
    const srcCount = db
      .prepare('SELECT COUNT(*) as c FROM question_source_records WHERE question_id = ?')
      .get(existingPublicQId) as { c: number };
    assert.ok(srcCount.c >= 1, 'Reused exact duplicate must append a question_source_records entry');

    // STRICT IDEMPOTENCY: Re-calling publish creates 0 duplicates
    const pub2 = await apiReq('POST', `/api/question-import/jobs/${jobId}/publish`, {
      token: adminToken,
      body: { publishMode: 'bank_and_paper' },
    });
    assert.equal(pub2.status, 200);
    assert.equal(pub2.json.publishedCount, 0);
    assert.equal(pub2.json.reusedDuplicateCount, 0);

    // Student B can NOW fetch & practice the published question in School A's course!
    const bankAfterA = await apiReq('GET', `/api/questions/bank?courseId=${courseSchoolAId}&keyword=192.168.20.0`, {
      token: studentBToken,
    });
    assert.equal(bankAfterA.status, 200);
    assert.equal((bankAfterA.json.questions as unknown[]).length, 1);

    // Cross-school isolation: School B's identically named course MUST have 0 questions from School A!
    const bankSchoolB = await apiReq('GET', `/api/questions/bank?courseId=${courseSchoolBId}`, { token: adminToken });
    assert.equal(bankSchoolB.status, 200);
    assert.equal((bankSchoolB.json.questions as unknown[]).length, 0);

    // Verify mastery table was NOT polluted for any student by publishing questions
    const masteryRows = db.prepare('SELECT COUNT(*) as c FROM user_kp_mastery').get() as { c: number };
    assert.equal(masteryRows.c, 0);
  });

  test('6. AI Answer Completion, Dual-Model Cross-Verify (never auto-human_verified) & Per-User Token Metering', async () => {
    const manualRes = await apiReq('POST', '/api/question-import/jobs', {
      token: studentAToken,
      body: {
        courseId: courseSchoolAId,
        entryMode: 'manual',
        sourceType: 'past_exam',
        manualQuestion: {
          type: 'single_choice',
          stem: '一个 /27 子网最多支持多少台可用主机？',
          options: ['A. 14', 'B. 30', 'C. 32', 'D. 62'],
          answer: '',
          explanation: '',
          difficulty: 'medium',
        },
      },
    });
    assert.equal(manualRes.status, 201);
    const jobId = String((manualRes.json.job as Record<string, unknown>).id);
    const detail = await apiReq('GET', `/api/question-import/jobs/${jobId}`, { token: studentAToken });
    const itemId = String((detail.json.items as Array<Record<string, unknown>>)[0].id);

    // Run AI Answer Completion as Student A
    const compRes = await apiReq('POST', `/api/question-import/items/${itemId}/ai-complete`, { token: studentAToken });
    assert.equal(compRes.status, 200);
    const compItem = compRes.json.item as Record<string, unknown>;
    assert.equal(compItem.answer, 'B');
    assert.equal(compItem.answerSource, 'ai_completed');

    // Run Dual-Model Cross-Verify as Student A
    const verifyRes = await apiReq('POST', `/api/question-import/items/${itemId}/dual-verify`, { token: studentAToken });
    assert.equal(verifyRes.status, 200);
    const verifiedItem = verifyRes.json.item as Record<string, unknown>;
    const dv = verifiedItem.aiVerify as { status: string; primaryModel?: string; verifyModel?: string; verifyAnswer?: string };
    assert.equal(dv.status, 'consistent');
    assert.ok(dv.verifyModel, 'Dual verify should record secondary verifyModel');
    // Crucial safety rule: Dual-model consistency MUST NOT auto-mark human_verified!
    assert.notEqual(verifiedItem.status, 'approved');
    assert.notEqual(verifiedItem.status, 'published');

    // Verify AI usage logs attributed strictly to studentAId under dedicated import feature keys
    const usageRows = db
      .prepare(
        `SELECT user_id, feature, total_tokens FROM ai_usage_logs
         WHERE feature IN ('import_answer_complete', 'import_answer_verify')`
      )
      .all() as Array<{ user_id: string; feature: string; total_tokens: number }>;
    assert.ok(usageRows.some((r) => r.user_id === studentAId && r.feature === 'import_answer_complete' && r.total_tokens > 0));
    assert.ok(usageRows.some((r) => r.user_id === studentAId && r.feature === 'import_answer_verify' && r.total_tokens > 0));
    assert.ok(usageRows.every((r) => r.user_id === studentAId), 'Import AI tokens must be billed only to initiating student');
  });

  test('7. Workbench Split, Merge, Batch-Update, Revision Decision & Crash Recovery (recoverInterruptedImportJobs)', async () => {
    const createRes = await apiReq('POST', '/api/question-import/jobs', {
      token: studentAToken,
      body: {
        courseId: courseSchoolAId,
        entryMode: 'text',
        aiCompleteExplanation: false,
        rawPastedText: '1. 第一部分题干内容。\n---SPLIT---\n第二道被粘连的题干内容。\n答案：正确',
      },
    });
    assert.equal(createRes.status, 201);
    const jobId = String((createRes.json.job as Record<string, unknown>).id);
    const detail = await apiReq('GET', `/api/question-import/jobs/${jobId}`, { token: studentAToken });
    const firstId = String((detail.json.items as Array<Record<string, unknown>>)[0].id);

    // Split item
    const splitRes = await apiReq('POST', `/api/question-import/items/${firstId}/split`, {
      token: studentAToken,
      body: { marker: '---SPLIT---' },
    });
    assert.equal(splitRes.status, 200);
    const splitItems = splitRes.json.items as Array<{ id: string }>;
    assert.equal(splitItems.length, 2);

    // Batch update chapter + difficulty + KP
    const batchRes = await apiReq('POST', `/api/question-import/jobs/${jobId}/batch-update`, {
      token: studentAToken,
      body: { itemIds: splitItems.map((x) => x.id), chapterId: chapterNetId, difficulty: 'hard', addKpId: kpTcpId },
    });
    assert.equal(batchRes.status, 200);
    assert.equal(batchRes.json.updatedCount, 2);

    // Merge back
    const mergeRes = await apiReq('POST', '/api/question-import/items/merge', {
      token: studentAToken,
      body: { primaryId: splitItems[0].id, secondaryId: splitItems[1].id },
    });
    assert.equal(mergeRes.status, 200);

    // Admin requests revision on submitted job -> job returns to review_ready for contributor edits, items marked needs_revision
    await apiReq('POST', `/api/question-import/jobs/${jobId}/submit`, { token: studentAToken });
    const revRes = await apiReq('POST', `/api/question-import/jobs/${jobId}/review-decision`, {
      token: adminToken,
      body: { action: 'needs_revision', reviewNote: '请补充选项内容' },
    });
    assert.equal(revRes.status, 200);
    assert.equal((revRes.json.job as Record<string, unknown>).status, 'review_ready');
    const revDetail = await apiReq('GET', `/api/question-import/jobs/${jobId}`, { token: studentAToken });
    assert.equal(((revDetail.json.items as Array<Record<string, unknown>>)[0]).status, 'needs_revision');

    // Simulate server crash mid-parsing and verify recoverInterruptedImportJobs() recovers cleanly
    db.prepare(`UPDATE question_import_jobs SET status = 'parsing' WHERE id = ?`).run(jobId);
    const recoveredCount = recoverInterruptedImportJobs();
    assert.ok(recoveredCount >= 1);
    const rowAfter = db.prepare('SELECT status, error_message FROM question_import_jobs WHERE id = ?').get(jobId) as {
      status: string;
      error_message: string;
    };
    assert.equal(rowAfter.status, 'paused');
    assert.match(rowAfter.error_message, /恢复/);

    // Verify Student A's My Contributions summary works
    const contribRes = await apiReq('GET', '/api/question-import/my-contributions', { token: studentAToken });
    assert.equal(contribRes.status, 200);
    assert.ok(Number(contribRes.json.totalJobs) >= 4);
  });
});

describe('Smart Question Import Center: Round 2 Hardening Regressions (10 Scenarios)', () => {
  test('8. [Skip Deferred] Marking skip excludes item from full & single publish with zero side effects and allows later publish', async () => {
    const text = [
      '1. TCP 拥塞控制中慢开始阶段每经过一个 RTT 拥塞窗口如何变化？',
      'A. 加 1  B. 加倍  C. 减半  D. 不变',
      '答案：B',
      '',
      '2. UDP 协议提供的是哪种传输服务？',
      'A. 面向连接可靠传输  B. 无连接不可靠传输  C. 流量控制传输  D. 拥塞控制传输',
      '答案：B',
    ].join('\n');

    const createRes = await apiReq('POST', '/api/question-import/jobs', {
      token: adminToken,
      body: {
        courseId: courseSchoolAId,
        entryMode: 'text',
        paperName: '2026暂不发布专项测试卷',
        publishMode: 'bank_and_paper',
        aiCompleteExplanation: false,
        rawPastedText: text,
      },
    });
    assert.equal(createRes.status, 201);
    const jobId = String((createRes.json.job as Record<string, unknown>).id);
    const detail = await waitForJobSettled(jobId, adminToken);
    const items = detail.items as Array<Record<string, unknown>>;
    assert.equal(items.length, 2);

    // Mark item 2 as `skip` (暂不发布)
    const updSkip = await apiReq('PUT', `/api/question-import/items/${items[1].id}`, {
      token: adminToken,
      body: { duplicateAction: 'skip' },
    });
    assert.equal(updSkip.status, 200);

    // Full publish should publish item 1 ONLY and skip item 2 cleanly
    const pubAll = await apiReq('POST', `/api/question-import/jobs/${jobId}/publish`, {
      token: adminToken,
      body: { publishMode: 'bank_and_paper' },
    });
    assert.equal(pubAll.status, 200);
    assert.equal(pubAll.json.publishedCount, 1);
    assert.equal(pubAll.json.skippedDeferredCount, 1);
    assert.equal((pubAll.json.blockedItems as unknown[]).length, 0);

    // Single publish on the skipped item must ALSO skip (same rule!)
    const pubSingleSkipped = await apiReq('POST', `/api/question-import/jobs/${jobId}/publish`, {
      token: adminToken,
      body: { itemIds: [items[1].id], publishMode: 'bank_and_paper' },
    });
    assert.equal(pubSingleSkipped.status, 200);
    assert.equal(pubSingleSkipped.json.publishedCount, 0);
    assert.equal(pubSingleSkipped.json.skippedDeferredCount, 1);

    // Verify item 2 created 0 public questions, 0 source records, 0 KP links, and is NOT in exam_template
    const afterSkipDetail = await apiReq('GET', `/api/question-import/jobs/${jobId}`, { token: adminToken });
    const afterItems = afterSkipDetail.json.items as Array<Record<string, unknown>>;
    assert.equal(afterItems[1].publishedQuestionId, null);
    assert.notEqual(afterItems[1].status, 'published');
    assert.notEqual(afterItems[1].status, 'rejected');
    const stats = (afterSkipDetail.json.job as Record<string, unknown>).stats as Record<string, number>;
    assert.equal(stats.publishedCount, 1);
    assert.equal(stats.skippedDeferredCount, 1);
    assert.equal(stats.rejectedCount, 0);

    const tplRow = db
      .prepare('SELECT question_items_json FROM exam_templates WHERE id = ?')
      .get(String(pubAll.json.publishedTemplateId)) as { question_items_json: string };
    assert.equal((JSON.parse(tplRow.question_items_json) as unknown[]).length, 1);

    // Later changing skip -> create_new allows item 2 to publish cleanly and join the paper template!
    await apiReq('PUT', `/api/question-import/items/${items[1].id}`, {
      token: adminToken,
      body: { duplicateAction: 'create_new' },
    });
    const pubLater = await apiReq('POST', `/api/question-import/jobs/${jobId}/publish`, {
      token: adminToken,
      body: { publishMode: 'bank_and_paper' },
    });
    assert.equal(pubLater.status, 200);
    assert.equal(pubLater.json.publishedCount, 1);
    assert.equal(pubLater.json.skippedAlreadyPublished, 1);
    const tplRow2 = db
      .prepare('SELECT question_items_json FROM exam_templates WHERE id = ?')
      .get(String(pubLater.json.publishedTemplateId)) as { question_items_json: string };
    assert.equal((JSON.parse(tplRow2.question_items_json) as unknown[]).length, 2);
  });

  test('9. [50-Question Batch Rebuild] Publish 40 items first then 10 one-by-one -> complete 50-question paper template & preserved order/attempts', async () => {
    const lines: string[] = ['一、单项选择题'];
    for (let i = 1; i <= 50; i++) {
      if (i === 31) lines.push('二、简答题');
      if (i <= 30) {
        lines.push(`${i}. 分批组卷测试选择题第${i}题：当主机位为 ${i + 1} 时网络特征是什么？`);
        lines.push(`A. 特征甲${i}  B. 特征乙${i}  C. 特征丙${i}  D. 特征丁${i}`);
        lines.push('答案：A');
      } else {
        lines.push(`${i}. 分批组卷测试简答题第${i}题：简述协议编号 P-${i} 的核心作用。`);
        lines.push(`答案：协议 P-${i} 用于保障网络可靠性。`);
      }
    }

    const createRes = await apiReq('POST', '/api/question-import/jobs', {
      token: adminToken,
      body: {
        courseId: courseSchoolAId,
        entryMode: 'text',
        examYear: '2026',
        paperName: '2026年50题分批发布完整试卷',
        publishMode: 'bank_and_paper',
        aiCompleteExplanation: false,
        rawPastedText: lines.join('\n'),
      },
    });
    assert.equal(createRes.status, 201);
    const jobId = String((createRes.json.job as Record<string, unknown>).id);
    const detail = await waitForJobSettled(jobId, adminToken);
    const items = detail.items as Array<Record<string, unknown>>;
    assert.equal(items.length, 50);

    // Assign independent scores (2 pts for Q1..30 = 60, 4 pts for Q31..50 = 80 -> total 140)
    for (let i = 0; i < 50; i++) {
      db.prepare('UPDATE question_import_items SET paper_score = ? WHERE id = ?').run(i < 30 ? 2 : 4, String(items[i].id));
    }

    // Step 1: Publish first 40 items
    const first40Ids = items.slice(0, 40).map((it) => String(it.id));
    const pub40 = await apiReq('POST', `/api/question-import/jobs/${jobId}/publish`, {
      token: adminToken,
      body: { itemIds: first40Ids, publishMode: 'bank_and_paper' },
    });
    assert.equal(pub40.status, 200);
    assert.equal(pub40.json.publishedCount, 40);
    const tplId = String(pub40.json.publishedTemplateId);
    assert.ok(tplId);
    const comp40 = pub40.json.paperCompleteness as { publishedCount: number; expectedCount: number; missingCount: number; scoreDiff: number };
    assert.equal(comp40.publishedCount, 40);
    assert.equal(comp40.expectedCount, 50);
    assert.equal(comp40.missingCount, 10);
    assert.equal(comp40.scoreDiff, 40);
    assert.ok((pub40.json.paperAuditWarnings as string[]).some((w) => w.includes('还缺 10 题')));

    // Record a simulated student attempt on Q1 to ensure subsequent publishes preserve student history!
    const q1Id = (pub40.json.createdQuestionIds as string[])[0];
    const attemptId = uid();
    db.prepare(`
      INSERT INTO question_attempts (id, user_id, course_id, question_id, source_mode, score_ratio, is_correct, earned_score, max_score, attempted_at)
      VALUES (?, ?, ?, ?, 'drill', 1, 1, 2, 2, ?)
    `).run(attemptId, studentBId, courseSchoolAId, q1Id, nowIso());

    // Step 2: Publish the remaining 10 items ONE BY ONE and verify template NEVER shrinks/overwrites!
    for (let idx = 40; idx < 50; idx++) {
      const pubOne = await apiReq('POST', `/api/question-import/jobs/${jobId}/publish`, {
        token: adminToken,
        body: { itemIds: [items[idx].id], publishMode: 'bank_and_paper' },
      });
      assert.equal(pubOne.status, 200);
      assert.equal(pubOne.json.publishedCount, 1);
      assert.equal(pubOne.json.publishedTemplateId, tplId);

      const tplRow = db
        .prepare('SELECT question_items_json, total_score FROM exam_templates WHERE id = ?')
        .get(tplId) as { question_items_json: string; total_score: number };
      const qItems = JSON.parse(tplRow.question_items_json) as Array<{ rawNumber: string; score: number; sectionTitle: string }>;
      assert.equal(qItems.length, idx + 1, `Template must retain all ${idx + 1} published items, not overwrite`);
    }

    // Verify final 50-question template preserves exact order 1..50, section structure, and independent scores
    const finalTpl = db
      .prepare('SELECT question_items_json, total_score FROM exam_templates WHERE id = ?')
      .get(tplId) as { question_items_json: string; total_score: number };
    const finalItems = JSON.parse(finalTpl.question_items_json) as Array<{ rawNumber: string; score: number; sectionTitle: string }>;
    assert.equal(finalItems.length, 50);
    assert.equal(finalItems[0].rawNumber, '1');
    assert.equal(finalItems[0].score, 2);
    assert.equal(finalItems[49].rawNumber, '50');
    assert.equal(finalItems[49].score, 4);
    assert.match(finalItems[49].sectionTitle, /简答题/);
    assert.equal(finalTpl.total_score, 140);

    // Verify historical student attempt untouched
    const attemptRow = db.prepare('SELECT id, earned_score FROM question_attempts WHERE id = ?').get(attemptId) as { id: string; earned_score: number };
    assert.equal(attemptRow.earned_score, 2);
  });

  test('10. [Idempotent Re-Publish] Re-publishing the exact same item creates 0 duplicate questions, 0 duplicate source records & 0 duplicate template entries', async () => {
    const createRes = await apiReq('POST', '/api/question-import/jobs', {
      token: adminToken,
      body: {
        courseId: courseSchoolAId,
        entryMode: 'manual',
        paperName: '重复发布幂等验证卷',
        publishMode: 'bank_and_paper',
        manualQuestion: {
          type: 'single_choice',
          stem: 'BGP 边界网关协议运行在哪个传输层协议之上？',
          options: ['A. UDP', 'B. TCP', 'C. ICMP', 'D. ARP'],
          answer: 'B',
          explanation: 'BGP 使用 TCP 179 端口。',
          paperScore: 3,
        },
      },
    });
    assert.equal(createRes.status, 201);
    const jobId = String((createRes.json.job as Record<string, unknown>).id);
    const detail = await apiReq('GET', `/api/question-import/jobs/${jobId}`, { token: adminToken });
    const itemId = String((detail.json.items as Array<Record<string, unknown>>)[0].id);

    const p1 = await apiReq('POST', `/api/question-import/jobs/${jobId}/publish`, {
      token: adminToken,
      body: { itemIds: [itemId], publishMode: 'bank_and_paper' },
    });
    assert.equal(p1.status, 200);
    assert.equal(p1.json.publishedCount, 1);
    const qid = (p1.json.createdQuestionIds as string[])[0];

    const p2 = await apiReq('POST', `/api/question-import/jobs/${jobId}/publish`, {
      token: adminToken,
      body: { itemIds: [itemId], publishMode: 'bank_and_paper' },
    });
    assert.equal(p2.status, 200);
    assert.equal(p2.json.publishedCount, 0);
    assert.equal(p2.json.skippedAlreadyPublished, 1);

    const srcCount = db
      .prepare('SELECT COUNT(*) AS c FROM question_source_records WHERE question_id = ? AND import_job_id = ?')
      .get(qid, jobId) as { c: number };
    assert.equal(srcCount.c, 1, 'Source provenance must not duplicate on re-publish');
  });

  test('11. [Direct Publish After Editing Type/Chapter/Score & Unified Serializer] Saves ALL fields and cleans incompatible choice options on type change', async () => {
    const createRes = await apiReq('POST', '/api/question-import/jobs', {
      token: adminToken,
      body: {
        courseId: courseSchoolAId,
        entryMode: 'manual',
        paperName: '编辑直发一致性测试卷',
        publishMode: 'bank_and_paper',
        manualQuestion: {
          type: 'single_choice',
          stem: '简述 DHCP 动态主机配置协议的四个报文交互阶段。',
          options: ['A. 临时选项1', 'B. 临时选项2'],
          answer: 'Discover -> Offer -> Request -> ACK',
          explanation: '四步广播/单播租约协商。',
          paperScore: 2,
        },
      },
    });
    const jobId = String((createRes.json.job as Record<string, unknown>).id);
    const detail = await apiReq('GET', `/api/question-import/jobs/${jobId}`, { token: adminToken });
    const item = (detail.json.items as Array<Record<string, unknown>>)[0];

    // Simulate frontend editing type -> short_answer, chapterId -> chapterNetId, paperScore -> 8, sectionTitle -> 三、简答题, rubric -> 2 items
    const editedDraft = {
      ...(item as unknown as Parameters<typeof serializeImportDraftPayload>[0]),
      sectionTitle: '三、简答题',
      rawNumber: '12',
      difficulty: 'hard' as const,
      chapterId: chapterNetId,
      paperScore: 8,
    };
    const afterTypeChange = applyQuestionTypeChangeToDraft(editedDraft, 'short_answer', 'A. 临时选项1\nB. 临时选项2');
    assert.equal(afterTypeChange.optionsText, '', 'Switching away from choice should clear local optionsText');
    const serialized = serializeImportDraftPayload(afterTypeChange.draft, afterTypeChange.optionsText, '写出四阶段名称(4分)\n说明广播与单播区别(4分)');
    assert.equal(serialized.type, 'short_answer');
    assert.equal(serialized.chapterId, chapterNetId);
    assert.equal(serialized.paperScore, 8);
    assert.equal(serialized.sectionTitle, '三、简答题');
    assert.equal(serialized.scoringRubric.length, 2);
    assert.deepEqual(serialized.options, []);

    const saveRes = await apiReq('PUT', `/api/question-import/items/${item.id}`, {
      token: adminToken,
      body: serialized,
    });
    assert.equal(saveRes.status, 200);
    const pubRes = await apiReq('POST', `/api/question-import/jobs/${jobId}/publish`, {
      token: adminToken,
      body: { itemIds: [item.id], publishMode: 'bank_and_paper' },
    });
    assert.equal(pubRes.status, 200);
    assert.equal(pubRes.json.publishedCount, 1);

    const qid = (pubRes.json.createdQuestionIds as string[])[0];
    const qRow = db.prepare('SELECT type, chapter_id, difficulty, options_json, rubric_json, source_basis FROM questions WHERE id = ?').get(qid) as Record<string, string>;
    assert.equal(qRow.type, 'short_answer');
    assert.equal(qRow.chapter_id, chapterNetId);
    assert.equal(qRow.difficulty, 'hard');
    assert.deepEqual(JSON.parse(qRow.options_json), []);
    assert.equal((JSON.parse(qRow.rubric_json) as string[]).length, 2);
    assert.match(qRow.source_basis, /三、简答题/);
  });

  test('12. [Answer Conflict Decisions & Option-Order Mapping] Reuse actually reuses, create_new requires decision, skip defers, option shuffle maps semantically', async () => {
    // Verify semantic option-order comparison directly
    const sameSemantic = compareAnswersWithOptionMapping(
      ['A. 62', 'B. 30', 'C. 64', 'D. 126'],
      'A',
      ['A. 30', 'B. 62', 'C. 64', 'D. 126'],
      'B'
    );
    assert.equal(sameSemantic.equivalent, true, 'Shuffled option A(62) matches existing B(62)');
    assert.equal(sameSemantic.optionOrderChanged, true);

    const wrongSemanticSameLetter = compareAnswersWithOptionMapping(
      ['A. 62', 'B. 30', 'C. 64', 'D. 126'],
      'B',
      ['A. 30', 'B. 62', 'C. 64', 'D. 126'],
      'B'
    );
    assert.equal(wrongSemanticSameLetter.equivalent, false, 'Shuffled option B(30) conflicts with existing B(62)');

    // Create 3 separate answer_conflict jobs against existingPublicQId
    const makeConflictItem = async (paperName: string) => {
      const r = await apiReq('POST', '/api/question-import/jobs', {
        token: adminToken,
        body: {
          courseId: courseSchoolAId,
          entryMode: 'manual',
          examYear: '2027',
          paperName,
          manualQuestion: {
            type: 'single_choice',
            stem: '某网络地址为 192.168.10.0/24，若要划分为 4 个等长子网，每个子网最多有多少台可用主机？',
            options: ['A. 30', 'B. 62', 'C. 64', 'D. 126'],
            answer: 'D', // Conflicts with existing 'B'
          },
        },
      });
      const jid = String((r.json.job as Record<string, unknown>).id);
      const det = await apiReq('GET', `/api/question-import/jobs/${jid}`, { token: adminToken });
      const it = (det.json.items as Array<Record<string, unknown>>)[0];
      assert.equal((it.duplicate as { kind: string }).kind, 'answer_conflict');
      return { jobId: jid, itemId: String(it.id) };
    };

    // Case A: reuse_existing MUST actually reuse existingPublicQId (NOT create a new question!)
    const cReuse = await makeConflictItem('冲突复用卷');
    const qCountBefore = (db.prepare('SELECT COUNT(*) AS c FROM questions WHERE course_id = ?').get(courseSchoolAId) as { c: number }).c;
    await apiReq('PUT', `/api/question-import/items/${cReuse.itemId}`, {
      token: adminToken,
      body: { duplicateAction: 'reuse_existing', decisionConfirmed: true },
    });
    const pubReuse = await apiReq('POST', `/api/question-import/jobs/${cReuse.jobId}/publish`, { token: adminToken });
    assert.equal(pubReuse.status, 200);
    assert.equal(pubReuse.json.reusedDuplicateCount, 1);
    assert.equal(pubReuse.json.publishedCount, 0);
    const qCountAfterReuse = (db.prepare('SELECT COUNT(*) AS c FROM questions WHERE course_id = ?').get(courseSchoolAId) as { c: number }).c;
    assert.equal(qCountAfterReuse, qCountBefore, 'reuse_existing on answer_conflict must NOT create a new question');
    const reuseDet = await apiReq('GET', `/api/question-import/jobs/${cReuse.jobId}`, { token: adminToken });
    assert.equal(((reuseDet.json.items as Array<Record<string, unknown>>)[0]).publishedQuestionId, existingPublicQId);

    // Case B: create_new with explicit manual decision creates 1 new question
    const cNew = await makeConflictItem('冲突新建卷');
    await apiReq('PUT', `/api/question-import/items/${cNew.itemId}`, {
      token: adminToken,
      body: { duplicateAction: 'create_new', decisionConfirmed: true },
    });
    const pubNew = await apiReq('POST', `/api/question-import/jobs/${cNew.jobId}/publish`, { token: adminToken });
    assert.equal(pubNew.status, 200);
    assert.equal(pubNew.json.publishedCount, 1);

    // Case C: skip stays in staging with 0 questions & 0 source records
    const cSkip = await makeConflictItem('冲突跳过卷');
    await apiReq('PUT', `/api/question-import/items/${cSkip.itemId}`, {
      token: adminToken,
      body: { duplicateAction: 'skip', decisionConfirmed: true },
    });
    const pubSkip = await apiReq('POST', `/api/question-import/jobs/${cSkip.jobId}/publish`, { token: adminToken });
    assert.equal(pubSkip.status, 200);
    assert.equal(pubSkip.json.publishedCount, 0);
    assert.equal(pubSkip.json.skippedDeferredCount, 1);
    const skipDet = await apiReq('GET', `/api/question-import/jobs/${cSkip.jobId}`, { token: adminToken });
    assert.equal(((skipDet.json.items as Array<Record<string, unknown>>)[0]).publishedQuestionId, null);

    // Case D: Editing options/answer re-runs dedupe (fixing options shuffle + answer A->62 resolves conflict to option_order_variant!)
    const updReDedupe = await apiReq('PUT', `/api/question-import/items/${cSkip.itemId}`, {
      token: adminToken,
      body: { options: ['A. 62', 'B. 30', 'C. 64', 'D. 126'], answer: 'A' },
    });
    assert.equal(updReDedupe.status, 200);
    assert.equal(((updReDedupe.json.item as Record<string, unknown>).duplicate as { kind: string }).kind, 'option_order_variant');
  });

  test('13. [Intra-Batch Duplicates] Detects duplicates inside the same batch & reuses the first published question without double creation', async () => {
    const batchText = [
      '1. 以太网交换机工作在 OSI 参考模型的哪一层？',
      'A. 物理层  B. 数据链路层  C. 网络层  D. 运输层',
      '答案：B',
      '',
      '2. 以太网交换机工作在 OSI 参考模型的哪一层？',
      'A. 物理层  B. 数据链路层  C. 网络层  D. 运输层',
      '答案：B',
    ].join('\n');

    const createRes = await apiReq('POST', '/api/question-import/jobs', {
      token: adminToken,
      body: {
        courseId: courseSchoolAId,
        entryMode: 'text',
        paperName: '同批次去重测试卷',
        publishMode: 'bank_and_paper',
        aiCompleteExplanation: false,
        rawPastedText: batchText,
      },
    });
    const jobId = String((createRes.json.job as Record<string, unknown>).id);
    const detail = await waitForJobSettled(jobId, adminToken);
    const items = detail.items as Array<Record<string, unknown>>;
    assert.equal(items.length, 2);
    assert.equal((items[1].duplicate as { kind: string }).kind, 'exact_duplicate');
    assert.equal((items[1].duplicate as { matchedDraftItemId?: string }).matchedDraftItemId, items[0].id);

    const pub = await apiReq('POST', `/api/question-import/jobs/${jobId}/publish`, {
      token: adminToken,
      body: { publishMode: 'bank_and_paper' },
    });
    assert.equal(pub.status, 200);
    assert.equal(pub.json.publishedCount, 1, 'Only 1 new question should be created for identical intra-batch items');
    assert.equal(pub.json.reusedDuplicateCount, 1, 'Second intra-batch item should reuse the first question');
    const tplRow = db
      .prepare('SELECT question_items_json FROM exam_templates WHERE id = ?')
      .get(String(pub.json.publishedTemplateId)) as { question_items_json: string };
    assert.equal((JSON.parse(tplRow.question_items_json) as unknown[]).length, 1, 'Template deduplicates identical questionId');
  });

  test('14. [Publish Quality Gate] Blocks merged options, invalid choice/true_false answers, broken media files & prevents unverified AI batch stamp', async () => {
    // 1) Merged option + wrong single_choice multi-answer
    const badChoice = await apiReq('POST', '/api/question-import/jobs', {
      token: adminToken,
      body: {
        courseId: courseSchoolAId,
        entryMode: 'manual',
        manualQuestion: {
          type: 'single_choice',
          stem: '以下哪项是数据链路层的基本功能？',
          options: ['A. 封装成帧', 'B. 透明传输C. 差错检测', 'D. 路由选择'],
          answer: 'C',
        },
      },
    });
    const badChoiceJobId = String((badChoice.json.job as Record<string, unknown>).id);
    const badChoicePub = await apiReq('POST', `/api/question-import/jobs/${badChoiceJobId}/publish`, { token: adminToken });
    assert.equal(badChoicePub.json.publishedCount, 0);
    assert.equal((badChoicePub.json.blockedItems as unknown[]).length, 1);

    // 2) Invalid true_false answer
    const badTf = await apiReq('POST', '/api/question-import/jobs', {
      token: adminToken,
      body: {
        courseId: courseSchoolAId,
        entryMode: 'manual',
        manualQuestion: {
          type: 'true_false',
          stem: 'CSMA/CD 协议适用于无线局域网环境。',
          answer: '不确定',
        },
      },
    });
    const badTfJobId = String((badTf.json.job as Record<string, unknown>).id);
    const badTfPub = await apiReq('POST', `/api/question-import/jobs/${badTfJobId}/publish`, { token: adminToken });
    assert.equal(badTfPub.json.publishedCount, 0);
    assert.match(((badTfPub.json.blockedItems as Array<{ reason: string }>)[0]).reason, /判断题/);

    // 3) Broken media reference (non-existent materialMediaId)
    const badMedia = await apiReq('POST', '/api/question-import/jobs', {
      token: adminToken,
      body: {
        courseId: courseSchoolAId,
        entryMode: 'manual',
        manualQuestion: {
          type: 'short_answer',
          stem: '请分析网络拓扑中的关键路径与瓶颈链路。',
          answer: '瓶颈链路为 R1-R2。',
        },
      },
    });
    const badMediaJobId = String((badMedia.json.job as Record<string, unknown>).id);
    const badMediaDetail = await apiReq('GET', `/api/question-import/jobs/${badMediaJobId}`, { token: adminToken });
    const badMediaItemId = String((badMediaDetail.json.items as Array<Record<string, unknown>>)[0].id);
    db.prepare('UPDATE question_import_items SET media_items_json = ? WHERE id = ?').run(
      JSON.stringify([{ id: 'm1', url: '/api/media/materials/missing-id', role: 'stem', caption: '拓扑图', materialMediaId: 'missing-id' }]),
      badMediaItemId
    );
    const badMediaPub = await apiReq('POST', `/api/question-import/jobs/${badMediaJobId}/publish`, { token: adminToken });
    assert.equal(badMediaPub.json.publishedCount, 0);
    assert.match(((badMediaPub.json.blockedItems as Array<{ reason: string }>)[0]).reason, /图片/);

    // 4) Batch publishing an AI-completed item MUST NOT stamp it as human_verified!
    const aiBatch = await apiReq('POST', '/api/question-import/jobs', {
      token: adminToken,
      body: {
        courseId: courseSchoolAId,
        entryMode: 'text',
        aiCompleteExplanation: false,
        rawPastedText:
          '1. 滑动窗口协议中的发送窗口大小受限于什么？\nA. 仅接收窗口\nB. 接收窗口与拥塞窗口的较小值\nC. 最大报文段\nD. 往返时间\n\n2. 路由器转发分组依据什么表？\nA. MAC表\nB. 路由表\nC. ARP表\nD. 端口表\n答案：B',
      },
    });
    const aiBatchJobId = String((aiBatch.json.job as Record<string, unknown>).id);
    const aiBatchDet = await waitForJobSettled(aiBatchJobId, adminToken);
    const aiBatchItems = aiBatchDet.items as Array<Record<string, unknown>>;
    await apiReq('POST', `/api/question-import/items/${aiBatchItems[0].id}/ai-complete`, { token: adminToken });
    const aiBatchPub = await apiReq('POST', `/api/question-import/jobs/${aiBatchJobId}/publish`, { token: adminToken });
    assert.equal(aiBatchPub.status, 200);
    assert.equal(aiBatchPub.json.publishedCount, 2);
    const aiQid = (aiBatchPub.json.createdQuestionIds as string[])[0];
    const aiQRow = db.prepare('SELECT quality_status, verified_status FROM questions WHERE id = ?').get(aiQid) as {
      quality_status: string;
      verified_status: string;
    };
    assert.notEqual(aiQRow.verified_status, 'human_verified', 'Batch-published AI-completed item must NOT be stamped human_verified');
    assert.notEqual(aiQRow.quality_status, 'human_verified');
  });

  test('15. [Corrupted & Valid XLS Parsing] Rejects corrupted/truncated/empty .xls deterministically while parsing valid SpreadsheetML & HTML-table .xls', async () => {
    const tmpDir = path.join(TEST_DATA_DIR, 'xls-fixtures');
    fs.mkdirSync(tmpDir, { recursive: true });

    // Corrupted 4-byte OLE2 stub
    const brokenXls = path.join(tmpDir, 'broken.xls');
    fs.writeFileSync(brokenXls, Buffer.from([0xd0, 0xcf, 0x11, 0xe0]));
    const brokenRes = await parseImportFile({
      filePath: brokenXls,
      originalName: 'broken.xls',
      courseId: courseSchoolAId,
      jobId: 'job-xls-broken',
      ownerUserId: studentAId,
    });
    assert.equal(brokenRes.parseStatus, 'failed');
    assert.match(brokenRes.errorMessage || '', /损坏|xlsx|csv/i);

    // Empty .xls
    const emptyXls = path.join(tmpDir, 'empty.xls');
    fs.writeFileSync(emptyXls, Buffer.alloc(0));
    const emptyRes = await parseImportFile({
      filePath: emptyXls,
      originalName: 'empty.xls',
      courseId: courseSchoolAId,
      jobId: 'job-xls-empty',
      ownerUserId: studentAId,
    });
    assert.equal(emptyRes.parseStatus, 'failed');
    assert.match(emptyRes.errorMessage || '', /为空/);

    // Valid SpreadsheetML XML .xls (Excel 2003 XML format)
    const validXmlXls = path.join(tmpDir, 'valid_xml.xls');
    fs.writeFileSync(
      validXmlXls,
      `<?xml version="1.0" encoding="UTF-8"?>
<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">
  <Worksheet ss:Name="Sheet1"><Table>
    <Row><Cell><Data ss:Type="String">题型</Data></Cell><Cell><Data ss:Type="String">题干</Data></Cell><Cell><Data ss:Type="String">选项A</Data></Cell><Cell><Data ss:Type="String">选项B</Data></Cell><Cell><Data ss:Type="String">答案</Data></Cell></Row>
    <Row><Cell><Data ss:Type="String">单选题</Data></Cell><Cell><Data ss:Type="String">SMTP 协议默认端口为？</Data></Cell><Cell><Data ss:Type="String">25</Data></Cell><Cell><Data ss:Type="String">110</Data></Cell><Cell><Data ss:Type="String">A</Data></Cell></Row>
  </Table></Worksheet>
</Workbook>`,
      'utf8'
    );
    const validXmlRes = await parseImportFile({
      filePath: validXmlXls,
      originalName: 'valid_xml.xls',
      courseId: courseSchoolAId,
      jobId: 'job-xls-xml',
      ownerUserId: studentAId,
    });
    assert.equal(validXmlRes.parseStatus, 'parsed');
    assert.equal(validXmlRes.directQuestions?.length, 1);
    assert.match(validXmlRes.directQuestions![0].stem, /SMTP/);
    assert.equal(validXmlRes.directQuestions![0].answer, 'A');

    // Valid HTML-table .xls
    const validHtmlXls = path.join(tmpDir, 'valid_html.xls');
    fs.writeFileSync(
      validHtmlXls,
      '<html><body><table><tr><th>题型</th><th>题干</th><th>答案</th></tr><tr><td>判断题</td><td>ARP 请求报文以广播方式发送。</td><td>正确</td></tr></table></body></html>',
      'utf8'
    );
    const validHtmlRes = await parseImportFile({
      filePath: validHtmlXls,
      originalName: 'valid_html.xls',
      courseId: courseSchoolAId,
      jobId: 'job-xls-html',
      ownerUserId: studentAId,
    });
    assert.equal(validHtmlRes.parseStatus, 'parsed');
    assert.equal(validHtmlRes.directQuestions?.length, 1);
    assert.equal(validHtmlRes.directQuestions![0].answer, '正确');
  });

  test('16. [Role Permissions & Two-Student Draft/File/Material Isolation] Enforces strict admin-only publish and zero cross-student leakage', async () => {
    // Student A uploads a private screenshot job
    const stuAJobRes = await apiReq('POST', '/api/question-import/jobs', {
      token: studentAToken,
      body: {
        courseId: courseSchoolAId,
        entryMode: 'image',
        paperName: '学生A私密未公开草稿卷',
        aiCompleteExplanation: false,
        pastedImages: [{ name: 'stu_a_secret.png', dataUrl: `data:image/png;base64,${TINY_PNG_BASE64}` }],
      },
    });
    assert.equal(stuAJobRes.status, 201);
    const jobAId = String((stuAJobRes.json.job as Record<string, unknown>).id);
    const detA = await waitForJobSettled(jobAId, studentAToken);
    const itemAId = String((detA.items as Array<Record<string, unknown>>)[0].id);
    const mediaAId = String(((detA.availableMedia as Array<{ id: string }>)[0]).id);

    // Seed a private material owned by Student A in the same course
    const privMatId = uid();
    db.prepare(`
      INSERT INTO materials (id, course_id, title, category, file_name, file_type, raw_text, char_count, chapter_count, created_at, owner_user_id, visibility, uploaded_by_user_id)
      VALUES (?, ?, '学生A私人整理真题', 'past_exam', 'secret.txt', 'txt', '1. 私人真题内容？答案：A', 18, 0, ?, ?, 'private', ?)
    `).run(privMatId, courseSchoolAId, nowIso(), studentAId, studentAId);

    // Seed a private question owned by Student A (must NOT participate in Student B's public dedupe!)
    const privStem = '仅学生A私人可见的独有题目：VLAN 划分依据 IEEE 802.1Q 帧格式？';
    db.prepare(`
      INSERT INTO questions (id, course_id, type, stem, options_json, answer, explanation, difficulty, source, visibility, owner_user_id, stem_hash, created_at)
      VALUES (?, ?, 'true_false', ?, '[]', '正确', '', 'easy', 'manual', 'private', ?, ?, ?)
    `).run(uid(), courseSchoolAId, privStem, studentAId, computeStemHash(privStem), nowIso());

    // Student A CANNOT call admin-only endpoints (all 403)
    assert.equal((await apiReq('POST', `/api/question-import/jobs/${jobAId}/publish`, { token: studentAToken })).status, 403);
    assert.equal((await apiReq('POST', `/api/question-import/jobs/${jobAId}/review-decision`, { token: studentAToken, body: { action: 'rejected', reviewNote: 'x' } })).status, 403);
    assert.equal((await apiReq('GET', '/api/question-import/admin/queue', { token: studentAToken })).status, 403);
    assert.equal((await apiReq('PUT', '/api/question-import/config', { token: studentAToken, body: { dailyImportsPerStudent: 999 } })).status, 403);

    // Student B CANNOT access Student A's job, item, media file, or private material!
    assert.equal((await apiReq('GET', `/api/question-import/jobs/${jobAId}`, { token: studentBToken })).status, 403);
    assert.equal((await apiReq('PUT', `/api/question-import/items/${itemAId}`, { token: studentBToken, body: { stem: 'hacked' } })).status, 403);
    assert.equal((await apiReq('DELETE', `/api/question-import/items/${itemAId}`, { token: studentBToken })).status, 403);
    assert.equal((await apiReq('GET', `/api/media/materials/${mediaAId}`, { token: studentBToken })).status, 403);
    assert.equal(
      (
        await apiReq('POST', '/api/question-import/jobs', {
          token: studentBToken,
          body: { courseId: courseSchoolAId, entryMode: 'material', sourceMaterialId: privMatId },
        })
      ).status,
      403
    );

    // Student B creates own draft:
    // 1) Student A's private question MUST NOT show up as a duplicate for Student B!
    // 2) Student B CANNOT attach Student A's private mediaAId!
    const stuBJobRes = await apiReq('POST', '/api/question-import/jobs', {
      token: studentBToken,
      body: {
        courseId: courseSchoolAId,
        entryMode: 'manual',
        manualQuestion: { type: 'true_false', stem: privStem, answer: '正确' },
      },
    });
    assert.equal(stuBJobRes.status, 201);
    const jobBId = String((stuBJobRes.json.job as Record<string, unknown>).id);
    const detB = await apiReq('GET', `/api/question-import/jobs/${jobBId}`, { token: studentBToken });
    const itemB = (detB.json.items as Array<Record<string, unknown>>)[0];
    assert.equal((itemB.duplicate as { kind: string }).kind, 'none', 'Private question of Student A must NEVER participate in public dedupe for Student B');

    const stealMediaRes = await apiReq('PUT', `/api/question-import/items/${itemB.id}`, {
      token: studentBToken,
      body: {
        mediaItems: [{ id: 'steal', url: `/api/media/materials/${mediaAId}`, role: 'stem', caption: 'stolen', materialMediaId: mediaAId }],
      },
    });
    assert.equal(stealMediaRes.status, 403, 'Student B must be blocked from attaching Student A private media');

    // Uploading identical screenshot as Student A's unpublished draft must NOT leak Student A's draft paperName!
    const stuBSameImg = await apiReq('POST', '/api/question-import/jobs', {
      token: studentBToken,
      body: {
        courseId: courseSchoolAId,
        entryMode: 'image',
        aiCompleteExplanation: false,
        pastedImages: [{ name: 'stu_b_img.png', dataUrl: `data:image/png;base64,${TINY_PNG_BASE64}` }],
      },
    });
    assert.equal(stuBSameImg.status, 201);
    const detBSameImg = await waitForJobSettled(String((stuBSameImg.json.job as Record<string, unknown>).id), studentBToken);
    const logsB = ((detBSameImg.job as Record<string, unknown>).progress as { logs: string[] }).logs.join('\n');
    assert.ok(!logsB.includes('学生A私密未公开草稿卷'), 'Unpublished draft paper name must NOT leak across students');
  });
});

describe('Multimodal Vision Import, Lecture Cleaning, Type Cross-Validation & Per-Item Draft Durability', () => {
  test('17. [Multimodal Vision First] Routes image directly to Gemini native generateContent with inlineData + thinkingConfig (NEVER skipped by OCR length) & records telemetry', async () => {
    const beforeCount = capturedGeminiRequests.length;
    const realPng = buildRealSolidPng(240, 240);

    mockVisionResponseOverride = (_parsed, rawBody) => {
      if (rawBody.includes('二阶段异常复核')) return null;
      return {
        questions: [
          {
            rawNumber: '1',
            type: 'single_choice',
            stem: '某网课例题：设向量 $\\vec{a} = (-1, 2)$，满足 $\\sqrt{x^2 + 1} \\le 3$ 时 TCP 拥塞窗口如何变化？',
            options: ['A. 线性增长', 'B. 指数增长（慢开始）', 'C. 减半', 'D. 归零'],
            answer: '',
            answerSource: 'missing',
            candidateAnswerEvidence: '选项 B 右侧有老师红色手写对勾 ✓，仅供参考',
            removedAnnotations: ['选项B红色对勾', 'PPT页脚第12页', '视频播放进度条 14:32'],
            explanation: '慢开始阶段每经过一个 RTT 拥塞窗口翻倍。',
            difficulty: 'medium',
            confidence: 0.94,
            sourceBbox: [40, 60, 920, 410],
            needsImage: false,
          },
          {
            rawNumber: '2',
            type: 'short_answer',
            stem: '简述如图所示网络拓扑中路由器 R1 转发数据报至子网 192.168.2.0/24 的最长前缀匹配过程。',
            options: [],
            answer: '按目的地址与各表项掩码逐位与，选择前缀最长匹配项转发。',
            answerSource: 'original_paper',
            explanation: 'CIDR 路由查找遵循最长前缀匹配原则。',
            difficulty: 'medium',
            confidence: 0.91,
            sourceBbox: [40, 490, 920, 460],
            needsImage: true,
            figureBbox: [560, 520, 360, 280],
            figureHasUnremovableAnnotations: false,
            removedAnnotations: ['板书红圈'],
          },
        ],
      };
    };

    try {
      const res = await apiReq('POST', '/api/question-import/jobs', {
        token: adminToken,
        body: {
          courseId: courseSchoolAId,
          entryMode: 'image',
          sourceType: 'lecture_slide',
          paperName: '网课多题混合截图测试',
          aiCompleteExplanation: false,
          pastedImages: [{ name: 'lecture_mixed.png', dataUrl: `data:image/png;base64,${realPng.toString('base64')}` }],
        },
      });
      assert.equal(res.status, 201);
      const jobId = String((res.json.job as Record<string, unknown>).id);
      const detail = await waitForJobSettled(jobId, adminToken);

      // 1) Verify Gemini native generateContent received inlineData + thinkingConfig!
      const geminiCalls = capturedGeminiRequests.slice(beforeCount);
      assert.ok(geminiCalls.length >= 1, 'Image import MUST invoke Gemini generateContent directly');
      const firstBody = geminiCalls[0].body as {
        contents?: Array<{ parts?: Array<{ inlineData?: { mimeType?: string; data?: string } }> }>;
        generationConfig?: { thinkingConfig?: { thinkingBudget?: number; thinkingLevel?: string } };
      };
      const hasInlineImage = (firstBody.contents || []).some((c) =>
        (c.parts || []).some((p) => Boolean(p.inlineData?.data && p.inlineData?.mimeType?.startsWith('image/')))
      );
      assert.equal(hasInlineImage, true, 'Raw image bytes MUST be sent in Gemini inlineData');
      assert.ok(
        firstBody.generationConfig?.thinkingConfig &&
          (firstBody.generationConfig.thinkingConfig.thinkingBudget !== undefined ||
            firstBody.generationConfig.thinkingConfig.thinkingLevel !== undefined),
        'Gemini 2.5/3 vision call should include model-appropriate thinkingConfig'
      );

      // 2) Verify job recognition telemetry recorded engine/provider/model/tokens
      const job = detail.job as { progress: { recognition?: Record<string, unknown> } };
      assert.equal(job.progress.recognition?.engine, 'gemini_vision');
      assert.equal(job.progress.recognition?.providerId, 'gemini');
      assert.ok(Number(job.progress.recognition?.totalTokens || 0) > 0);

      // 3) Verify BOTH mixed question types (single_choice + short_answer) extracted cleanly!
      const items = detail.items as Array<Record<string, unknown>>;
      assert.equal(items.length, 2, 'Single screenshot with 2 mixed questions must produce 2 independent items');
      assert.equal(items[0].type, 'single_choice');
      assert.equal(items[1].type, 'short_answer');

      // 4) Verify lecture cleaning: math symbols preserved, options clean, teacher checkmark separated as candidateAnswerEvidence (NOT official answer!)
      assert.match(String(items[0].stem), /\\vec\{a\} = \(-1, 2\)/);
      assert.match(String(items[0].stem), /\\sqrt\{x\^2 \+ 1\} \\le 3/);
      assert.equal(items[0].answer, '', 'Teacher checkmark alone must NOT be stamped as official standard answer');
      const meta0 = items[0].extractionMeta as Record<string, unknown>;
      assert.match(String(meta0?.candidateAnswerEvidence || ''), /对勾/);
      assert.ok(Array.isArray(meta0?.removedAnnotations) && (meta0.removedAnnotations as string[]).length >= 2);
      assert.deepEqual(meta0?.sourceBbox, [40, 60, 920, 410]);

      // 5) Verify Q2 has independent sourceBbox AND figureBbox was cropped (NOT raw full answer-bearing screenshot!)
      const meta1 = items[1].extractionMeta as Record<string, unknown>;
      assert.deepEqual(meta1?.sourceBbox, [40, 490, 920, 460]);
      assert.deepEqual(meta1?.figureBbox, [560, 520, 360, 280]);
      // On macOS (sips) or Linux (Pillow), figureBbox auto-crop attaches a cropped figure image cleanly!
      const q2Media = items[1].mediaItems as Array<{ caption?: string }>;
      if (q2Media.length > 0) {
        assert.match(String(q2Media[0].caption || ''), /裁剪|配图|图/);
      }
      // Verify Q1 (which has needsImage=false) did NOT receive the full screenshot blindly!
      assert.equal((items[0].mediaItems as unknown[]).length, 0, 'Non-diagram question must NOT attach raw screenshot');
    } finally {
      mockVisionResponseOverride = null;
    }
  });

  test('18. [Type Cross-Validation, Code Preservation, Stage-2 Refinement & High-Confidence Batch Confirm]', async () => {
    const makeExtracted = (
      overrides: Partial<Parameters<typeof crossValidateExtractedQuestion>[0]>
    ): Parameters<typeof crossValidateExtractedQuestion>[0] => ({
      rawNumber: '1',
      sectionTitle: '',
      type: 'single_choice',
      stem: '',
      options: [],
      answer: '',
      answerSource: 'original_paper',
      originalAnswer: '',
      explanation: '',
      scoringRubric: [],
      subQuestions: [],
      sharedMaterial: '',
      difficulty: 'medium',
      paperScore: null,
      sourcePage: 1,
      kpHints: [],
      aiModel: 'gemini-2.5-flash',
      issues: [],
      ...overrides,
    });

    // A) A/B/C/D options misclassified as short_answer -> cross-validator flags contradiction & suggests single_choice
    const badChoice = crossValidateExtractedQuestion(
      makeExtracted({
        rawNumber: '1',
        type: 'short_answer',
        stem: '以下哪项属于网络层协议？（ ）',
        options: ['A. TCP', 'B. UDP', 'C. IP', 'D. HTTP'],
        answer: 'C',
        difficulty: 'easy',
      })
    );
    assert.equal(badChoice.consistent, false);
    assert.equal(badChoice.suggestedType, 'single_choice');
    assert.equal(badChoice.needsStage2, true);

    // B) C++ code with lines starting with A/B/C/D tokens must be flagged as code false-positive options
    const cppCodeQ = crossValidateExtractedQuestion(
      makeExtracted({
        rawNumber: '2',
        type: 'single_choice',
        stem: '阅读以下 C++ 代码并写出运行结果：\n```cpp\nint A = 1;\nint B = 2;\nstd::cout << A + B;\n```',
        options: ['A = 1;', 'B = 2;'],
        answer: '3',
      })
    );
    assert.equal(cppCodeQ.consistent, false);
    assert.equal(cppCodeQ.suggestedType, 'code_reading');

    // C) Short answer with no options must NEVER silently default to single_choice
    const shortQ = crossValidateExtractedQuestion(
      makeExtracted({
        rawNumber: '3',
        type: 'single_choice',
        stem: '请简述面向对象设计中的开闭原则及其核心意义。',
        options: [],
        answer: '对扩展开放，对修改关闭。',
      })
    );
    assert.equal(shortQ.consistent, false);
    assert.equal(shortQ.suggestedType, 'short_answer');

    // D) End-to-end Stage-2 refinement + high-confidence batch confirm on an image job
    const realPng = buildRealSolidPng(200, 200);
    let stage2Called = false;
    mockVisionResponseOverride = (_parsed, rawBody) => {
      if (rawBody.includes('二次精校复核')) {
        stage2Called = true;
        return {
          type: 'single_choice',
          typeConfidence: 0.97,
          typeUncertain: false,
          confidence: 0.96,
          stem: '关于 UML 时序图与类图的说法，正确的是？',
          options: ['A. 时序图描述静态结构', 'B. 类图描述动态交互', 'C. 时序图强调对象间消息的时间顺序', 'D. 用例图替代代码实现'],
          answer: 'C',
          reviewNote: '含完整 A-D 选项且答案为单字母 C，已校正为单选题',
        };
      }
      return {
        questions: [
          {
            // Deliberately contradictory type (short_answer with 4 options!) to trigger Stage-2 targeted refinement
            rawNumber: '1',
            type: 'short_answer',
            stem: '关于 UML 时序图与类图的说法，正确的是？',
            options: ['A. 时序图描述静态结构', 'B. 类图描述动态交互', 'C. 时序图强调对象间消息的时间顺序', 'D. 用例图替代代码实现'],
            answer: 'C',
            answerSource: 'original_paper',
            explanation: 'UML 时序图用于描述对象间按时间顺序传递的消息。',
            difficulty: 'easy',
            confidence: 0.65,
          },
          {
            // Clean high-confidence question (should NOT waste Stage-2 call, SHOULD be batch-confirmed!)
            rawNumber: '2',
            type: 'true_false',
            stem: 'TCP 协议提供面向连接的可靠字节流服务。',
            options: [],
            answer: '正确',
            answerSource: 'original_paper',
            explanation: 'TCP 通过序列号、确认和重传保证可靠性。',
            difficulty: 'easy',
            confidence: 0.97,
          },
          {
            // Missing answer + figure with unremovable annotation (must NOT be auto-confirmed!)
            rawNumber: '3',
            type: 'short_answer',
            stem: '如图所示电路图，求节点 A 电压。',
            options: [],
            answer: '',
            answerSource: 'missing',
            needsImage: true,
            figureHasUnremovableAnnotations: true,
            confidence: 0.52,
          },
        ],
      };
    };

    try {
      const res = await apiReq('POST', '/api/question-import/jobs', {
        token: adminToken,
        body: {
          courseId: courseSchoolAId,
          entryMode: 'image',
          paperName: '二阶段复核与批量确认测试',
          aiCompleteExplanation: false,
          pastedImages: [{ name: 'uml_and_circuit.png', dataUrl: `data:image/png;base64,${realPng.toString('base64')}` }],
        },
      });
      assert.equal(res.status, 201);
      const jobId = String((res.json.job as Record<string, unknown>).id);
      const detail = await waitForJobSettled(jobId, adminToken);
      assert.equal(stage2Called, true, 'Contradictory item must trigger Stage-2 targeted refinement');

      const items = detail.items as Array<Record<string, unknown>>;
      assert.equal(items.length, 3);
      assert.equal(items[0].type, 'single_choice', 'Stage-2 must fix short_answer-with-4-options to single_choice');
      assert.equal(items[1].type, 'true_false');
      assert.equal((items[2].extractionMeta as { figureHasUnremovableAnnotations?: boolean })?.figureHasUnremovableAnnotations, true);

      // Batch confirm high-confidence items: Q1 & Q2 become approved, Q3 (missing answer/image) stays pending!
      const confirmRes = await apiReq('POST', `/api/question-import/jobs/${jobId}/confirm-high-confidence`, {
        token: adminToken,
      });
      assert.equal(confirmRes.status, 200);
      assert.equal(confirmRes.json.confirmedCount, 2, 'Only clean high-confidence items Q1 and Q2 should be batch-confirmed');
      const afterConfirm = await apiReq('GET', `/api/question-import/jobs/${jobId}`, { token: adminToken });
      const afterItems = afterConfirm.json.items as Array<Record<string, unknown>>;
      assert.equal(afterItems[0].status, 'approved');
      assert.equal(afterItems[1].status, 'approved');
      assert.notEqual(afterItems[2].status, 'approved', 'Problematic Q3 must remain unconfirmed for manual review');
    } finally {
      mockVisionResponseOverride = null;
    }
  });

  test('19. [Per-Item Draft Store, Q1→Q2→Q1, Rapid 10-Item Switch, Non-Destructive Version Conflict & Two-Account Storage Isolation]', () => {
    // Provide isolated in-memory localStorage shim for Node unit verification
    const memStore = new Map<string, string>();
    const prevStorage = (globalThis as Record<string, unknown>).localStorage;
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        get length() {
          return memStore.size;
        },
        key(i: number) {
          return Array.from(memStore.keys())[i] ?? null;
        },
        getItem(k: string) {
          return memStore.has(k) ? memStore.get(k)! : null;
        },
        setItem(k: string, v: string) {
          memStore.set(k, String(v));
        },
        removeItem(k: string) {
          memStore.delete(k);
        },
        clear() {
          memStore.clear();
        },
      },
    });

    try {
      const makeServerItem = (id: string, num: string, stem: string, updatedAt: string) => ({
        id,
        jobId: 'job-draft-1',
        courseId: courseSchoolAId,
        contributorUserId: 'user-A',
        sortOrder: Number(num),
        rawNumber: num,
        sectionTitle: '一、选择题',
        type: 'single_choice' as const,
        stem,
        options: ['A. 1', 'B. 2', 'C. 3', 'D. 4'],
        answer: 'A',
        answerSource: 'original_paper' as const,
        originalAnswer: 'A',
        explanation: '原解析',
        difficulty: 'medium' as const,
        paperScore: 2,
        chapterId: null,
        examYear: '2026',
        paperName: '测试卷',
        sourceType: 'past_exam' as const,
        sharedMaterial: '',
        subQuestions: [],
        scoringRubric: [],
        mediaItems: [],
        answerMediaItems: [],
        needsImage: false,
        imageIssueNote: '',
        sourcePage: 1,
        sourceFileId: null,
        recommendedKps: [],
        suggestedNewKps: [],
        duplicate: { kind: 'none' as const, similarityScore: 0, reason: '' },
        aiVerify: { status: 'not_run' as const },
        status: 'pending_contributor' as const,
        confidence: 0.9,
        issues: [],
        aiModel: 'gemini-2.5-flash',
        reviewNote: '',
        reviewerUserId: null,
        publishedQuestionId: null,
        createdAt: updatedAt,
        updatedAt,
      });

      // A) Edit Q1 -> switch across 10 items -> return to Q1: EVERY item's local edit survives independently!
      for (let i = 1; i <= 10; i++) {
        const srv = makeServerItem(`item-${i}`, String(i), `原始题干 ${i}`, '2027-01-01T08:00:00Z');
        const edited = { ...srv, stem: `用户已修改题干 ${i}（未点保存）`, answer: 'B' };
        saveLocalImportDraft('user-A', courseSchoolAId, 'job-draft-1', srv.id, {
          draft: edited,
          optionsText: edited.options.join('\n'),
          rubricText: '',
          baseUpdatedAt: srv.updatedAt,
          editSeq: i,
          savedAt: Date.now(),
        });
      }

      // Reload after F5: Q1 and Q8 restore exact unsaved edits with local_only status!
      const q1Srv = makeServerItem('item-1', '1', '原始题干 1', '2027-01-01T08:00:00Z');
      const q1Reconciled = reconcileServerItemWithDraft({
        existing: undefined,
        serverItem: q1Srv,
        userId: 'user-A',
        courseId: courseSchoolAId,
        jobId: 'job-draft-1',
      });
      assert.equal(q1Reconciled.draft.stem, '用户已修改题干 1（未点保存）');
      assert.equal(q1Reconciled.draft.answer, 'B');
      assert.equal(q1Reconciled.status, 'local_only');

      const q8Srv = makeServerItem('item-8', '8', '原始题干 8', '2027-01-01T08:00:00Z');
      const q8Reconciled = reconcileServerItemWithDraft({
        existing: undefined,
        serverItem: q8Srv,
        userId: 'user-A',
        courseId: courseSchoolAId,
        jobId: 'job-draft-1',
      });
      assert.equal(q8Reconciled.draft.stem, '用户已修改题干 8（未点保存）');

      // B) CRITICAL BUG FIX: When server updatedAt moved ahead, NEVER delete local draft — flag 'conflict' and preserve BOTH!
      const q1NewerSrv = makeServerItem('item-1', '1', '服务端更新后的题干 1', '2027-01-01T09:30:00Z');
      const conflictState = reconcileServerItemWithDraft({
        existing: undefined,
        serverItem: q1NewerSrv,
        userId: 'user-A',
        courseId: courseSchoolAId,
        jobId: 'job-draft-1',
      });
      assert.equal(conflictState.status, 'conflict', 'Mismatched baseUpdatedAt MUST enter conflict state instead of deleting draft');
      assert.equal(conflictState.draft.stem, '用户已修改题干 1（未点保存）', 'Local unsaved edit MUST be preserved');
      assert.equal(conflictState.conflictServerItem?.stem, '服务端更新后的题干 1', 'Server latest item MUST be attached for diff/resolve');
      assert.ok(loadLocalImportDraft('user-A', courseSchoolAId, 'job-draft-1', 'item-1') !== null, 'Local storage backup MUST NOT be deleted on conflict');

      // C) In-memory background polling MUST NEVER clobber unsaved edits while typing
      const pollResult = reconcileServerItemWithDraft({
        existing: q8Reconciled,
        serverItem: q8Srv,
        userId: 'user-A',
        courseId: courseSchoolAId,
        jobId: 'job-draft-1',
      });
      assert.equal(pollResult.draft.stem, '用户已修改题干 8（未点保存）');

      // D) Two-account strict storage isolation: user-B CANNOT read user-A's drafts, and clearing user-A keeps user-B intact!
      assert.equal(loadLocalImportDraft('user-B', courseSchoolAId, 'job-draft-1', 'item-1'), null);
      saveLocalImportDraft('user-B', courseSchoolAId, 'job-draft-1', 'item-1', {
        draft: makeServerItem('item-1', '1', '用户B独立草稿', '2027-01-01T08:00:00Z'),
        optionsText: '',
        rubricText: '',
        baseUpdatedAt: '2027-01-01T08:00:00Z',
        editSeq: 1,
        savedAt: Date.now(),
      });
      clearAllLocalImportDraftsForUser('user-A');
      assert.equal(loadLocalImportDraft('user-A', courseSchoolAId, 'job-draft-1', 'item-1'), null);
      assert.equal(loadLocalImportDraft('user-B', courseSchoolAId, 'job-draft-1', 'item-1')?.draft.stem, '用户B独立草稿');
      clearLocalImportDraft('user-B', courseSchoolAId, 'job-draft-1', 'item-1');
    } finally {
      if (prevStorage === undefined) {
        delete (globalThis as Record<string, unknown>).localStorage;
      } else {
        Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: prevStorage });
      }
    }
  });

  test('20. [P1 Auto-Save Anomaly Guard & Batch Confirm Quality Re-Check] Preserves typeUncertain/suspectedRecognitionError across full-payload autosave & requires explicit confirmation', async () => {
    const createRes = await apiReq('POST', '/api/question-import/jobs', {
      token: adminToken,
      body: {
        courseId: courseSchoolAId,
        entryMode: 'manual',
        manualQuestion: {
          type: 'single_choice',
          stem: '以下哪项协议负责将 IP 地址解析为 MAC 地址？',
          options: ['A. DNS', 'B. ARP', 'C. ICMP', 'D. BGP'],
          answer: 'B',
          explanation: '初始解析',
          paperScore: 2,
        },
      },
    });
    assert.equal(createRes.status, 201);
    const jobId = String((createRes.json.job as Record<string, unknown>).id);
    const det0 = await apiReq('GET', `/api/question-import/jobs/${jobId}`, { token: adminToken });
    const item0 = (det0.json.items as Array<Record<string, unknown>>)[0];
    const itemId = String(item0.id);

    // Seed original AI recognition anomaly flags + audit evidence directly on this staging item
    const originalMeta = {
      engine: 'gemini_vision',
      providerId: 'gemini',
      model: 'gemini-2.5-flash',
      confidence: 0.61,
      typeConfidence: 0.58,
      typeUncertain: true,
      suspectedRecognitionError: true,
      stage2Reviewed: true,
      stage2Reason: '截图边缘模糊，题型与选项置信度偏低',
      candidateAnswerEvidence: '选项 B 旁有红色手写对勾',
      removedAnnotations: ['红色对勾', 'PPT页脚'],
    };
    db.prepare('UPDATE question_import_items SET extraction_meta_json = ? WHERE id = ?').run(
      JSON.stringify(originalMeta),
      itemId
    );
    const detFlagged = await apiReq('GET', `/api/question-import/jobs/${jobId}`, { token: adminToken });
    const flagged = (detFlagged.json.items as Array<Record<string, unknown>>)[0];

    // 1) Simulate frontend autosave sending FULL payload where ONLY explanation & paperScore & chapterId changed
    const autoSaveRes = await apiReq('PUT', `/api/question-import/items/${itemId}`, {
      token: adminToken,
      body: {
        type: flagged.type,
        stem: flagged.stem,
        options: flagged.options,
        answer: flagged.answer,
        explanation: '补充更详细的解析：ARP 广播请求，单播响应。',
        paperScore: 4,
        chapterId: chapterNetId,
        expectedUpdatedAt: flagged.updatedAt,
        saveMode: 'autosave',
        // Even if a buggy client sent status/confirm flags in autosave mode, backend MUST ignore them!
        status: 'approved',
        confirmType: true,
        confirmRecognition: true,
      },
    });
    assert.equal(autoSaveRes.status, 200);
    const afterAuto = autoSaveRes.json.item as Record<string, unknown>;
    const afterAutoMeta = afterAuto.extractionMeta as Record<string, unknown>;
    assert.equal(afterAutoMeta.typeUncertain, true, 'Autosave editing explanation/score/chapter MUST NOT clear typeUncertain');
    assert.equal(afterAutoMeta.suspectedRecognitionError, true, 'Autosave MUST NOT clear suspectedRecognitionError');
    assert.equal(afterAutoMeta.confidence, 0.61, 'Original AI confidence MUST be preserved');
    assert.equal(afterAutoMeta.stage2Reviewed, true, 'Original Stage-2 audit flag MUST be preserved');
    assert.equal(afterAutoMeta.stage2Reason, originalMeta.stage2Reason);
    assert.notEqual(afterAuto.status, 'approved', 'Autosave MUST NEVER auto-approve an item');

    // 2) Batch confirm high-confidence MUST skip this unresolved anomaly item!
    const hcBefore = await apiReq('POST', `/api/question-import/jobs/${jobId}/confirm-high-confidence`, {
      token: adminToken,
      body: { minConfidence: 0.5 },
    });
    assert.equal(hcBefore.status, 200);
    assert.equal(hcBefore.json.confirmedCount, 0, 'Unconfirmed anomaly item MUST be skipped by high-confidence batch confirm');
    assert.equal(hcBefore.json.skippedCount, 1);

    // 3) Explicit manual confirmation resolves anomaly flags while preserving original AI audit evidence!
    const confirmRes = await apiReq('PUT', `/api/question-import/items/${itemId}`, {
      token: adminToken,
      body: {
        expectedUpdatedAt: afterAuto.updatedAt,
        saveMode: 'manual',
        confirmType: true,
        confirmRecognition: true,
      },
    });
    assert.equal(confirmRes.status, 200);
    const confirmedItem = confirmRes.json.item as Record<string, unknown>;
    const confirmedMeta = confirmedItem.extractionMeta as Record<string, unknown>;
    assert.equal(confirmedMeta.typeUncertain, false);
    assert.equal(confirmedMeta.suspectedRecognitionError, false);
    assert.equal(confirmedMeta.humanConfirmedType, true);
    assert.equal(confirmedMeta.humanConfirmedRecognition, true);
    assert.equal(confirmedMeta.confidence, 0.61, 'Original AI confidence remains preserved after human confirmation');
    assert.equal(confirmedMeta.stage2Reason, originalMeta.stage2Reason);

    // 4) High-confidence batch confirm re-runs FULL quality check: break choice options via DB and confirm it STILL rejects!
    db.prepare('UPDATE question_import_items SET options_json = ? WHERE id = ?').run(
      JSON.stringify(['A. DNS', 'B. ARPC. ICMP', 'D. BGP']),
      itemId
    );
    const hcBroken = await apiReq('POST', `/api/question-import/jobs/${jobId}/confirm-high-confidence`, {
      token: adminToken,
      body: { minConfidence: 0.5 },
    });
    assert.equal(hcBroken.status, 200);
    assert.equal(hcBroken.json.confirmedCount, 0, 'Batch confirm MUST re-run quality validation and reject merged options');
    assert.ok(Array.isArray(hcBroken.json.skippedReasons) && (hcBroken.json.skippedReasons as unknown[]).length === 1);
  });

  test('21. [P1 Multi-Window Optimistic Locking (409) & 3-Way Merge] Prevents silent overwrite across concurrent windows and merges non-conflicting fields cleanly', async () => {
    const createRes = await apiReq('POST', '/api/question-import/jobs', {
      token: adminToken,
      body: {
        courseId: courseSchoolAId,
        entryMode: 'manual',
        manualQuestion: {
          type: 'short_answer',
          stem: '初始题干：简述 TCP 流量控制与拥塞控制的区别。',
          answer: '流量控制端到端，拥塞控制全局性。',
          explanation: '初始解析',
          paperScore: 5,
        },
      },
    });
    assert.equal(createRes.status, 201);
    const jobId = String((createRes.json.job as Record<string, unknown>).id);
    const det0 = await apiReq('GET', `/api/question-import/jobs/${jobId}`, { token: adminToken });
    const baseItem = (det0.json.items as Array<Record<string, unknown>>)[0] as unknown as Parameters<
      typeof mergeImportDraftThreeWay
    >[0]['base'];

    // Window A edits stem based on v0 -> succeeds (v1)
    const winARes = await apiReq('PUT', `/api/question-import/items/${baseItem.id}`, {
      token: adminToken,
      body: {
        stem: '窗口A修改后的题干：简述 TCP 流量控制与拥塞控制的本质区别。',
        explanation: baseItem.explanation,
        expectedUpdatedAt: baseItem.updatedAt,
        saveMode: 'autosave',
      },
    });
    assert.equal(winARes.status, 200);
    const serverV1 = winARes.json.item as unknown as Parameters<typeof mergeImportDraftThreeWay>[0]['server'];
    assert.notEqual(serverV1.updatedAt, baseItem.updatedAt, 'updatedAt must strictly advance on every update');

    // Window B autosaves explanation edit using stale baseUpdatedAt (v0) -> MUST return HTTP 409 + latestItem!
    const winBRes = await apiReq('PUT', `/api/question-import/items/${baseItem.id}`, {
      token: adminToken,
      body: {
        stem: baseItem.stem,
        explanation: '窗口B补充的详细解析：流量控制靠接收窗口 rwnd，拥塞控制靠拥塞窗口 cwnd。',
        expectedUpdatedAt: baseItem.updatedAt,
        saveMode: 'autosave',
      },
    });
    assert.equal(winBRes.status, 409, 'Stale expectedUpdatedAt MUST return HTTP 409 VERSION_CONFLICT');
    assert.equal(winBRes.json.code, 'VERSION_CONFLICT');
    const latestFrom409 = winBRes.json.latestItem as unknown as Parameters<typeof mergeImportDraftThreeWay>[0]['server'];
    assert.equal(latestFrom409.updatedAt, serverV1.updatedAt);
    assert.match(latestFrom409.stem, /窗口A修改后的题干/);

    // Verify DB was NOT overwritten by Window B's stale autosave
    const checkDb = await apiReq('GET', `/api/question-import/jobs/${jobId}`, { token: adminToken });
    const dbItem = (checkDb.json.items as Array<Record<string, unknown>>)[0];
    assert.match(String(dbItem.stem), /窗口A修改后的题干/);
    assert.equal(dbItem.explanation, '初始解析');

    // 3-way merge combines Window A's stem + Window B's explanation with 0 conflicts!
    const merged = mergeImportDraftThreeWay({
      base: baseItem,
      local: {
        ...baseItem,
        explanation: '窗口B补充的详细解析：流量控制靠接收窗口 rwnd，拥塞控制靠拥塞窗口 cwnd。',
      },
      localOptionsText: '',
      localRubricText: '',
      server: latestFrom409,
    });
    assert.equal(merged.conflictFields.length, 0);
    assert.match(merged.mergedDraft.stem, /窗口A修改后的题干/);
    assert.match(merged.mergedDraft.explanation, /窗口B补充的详细解析/);

    // Saving merged payload against v1 succeeds cleanly
    const mergedSave = await apiReq('PUT', `/api/question-import/items/${baseItem.id}`, {
      token: adminToken,
      body: {
        stem: merged.mergedDraft.stem,
        explanation: merged.mergedDraft.explanation,
        expectedUpdatedAt: latestFrom409.updatedAt,
        saveMode: 'manual',
      },
    });
    assert.equal(mergedSave.status, 200);
    assert.match(String((mergedSave.json.item as Record<string, unknown>).stem), /窗口A修改后的题干/);
    assert.match(String((mergedSave.json.item as Record<string, unknown>).explanation), /窗口B补充的详细解析/);

    // When BOTH windows edit stem differently, 3-way merge flags '题干' conflict and explicit forceOverwrite succeeds
    const clash = mergeImportDraftThreeWay({
      base: baseItem,
      local: { ...baseItem, stem: '窗口B改写的新题干' },
      localOptionsText: '',
      localRubricText: '',
      server: latestFrom409,
    });
    assert.deepEqual(clash.conflictFields, ['题干']);

    const forceRes = await apiReq('PUT', `/api/question-import/items/${baseItem.id}`, {
      token: adminToken,
      body: {
        stem: '窗口B明确选择覆盖的新题干',
        expectedUpdatedAt: baseItem.updatedAt,
        forceOverwrite: true,
        saveMode: 'manual',
      },
    });
    assert.equal(forceRes.status, 200);
    assert.equal((forceRes.json.item as Record<string, unknown>).stem, '窗口B明确选择覆盖的新题干');
  });

  test('22. [P1 Workbench Draft Consistency Guard & Gemini 3/2.5 Thinking Matrix] Enforces strict sync before all actions and validates Gemini 3 thinkingLevel', async () => {
    const wbSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/features/question-import/components/ImportReviewWorkbench.tsx'),
      'utf8'
    );
    // handleBatchConfirmHighConfidence MUST NOT silently ignore sync errors!
    assert.ok(!wbSrc.includes('throwOnError: false'), 'Workbench must NEVER use throwOnError: false before batch confirm');
    assert.match(wbSrc, /ensureDraftsSyncedOrAbort\(\{\s*actionLabel:\s*'批量确认高置信度题'\s*\}\)/);
    assert.match(wbSrc, /ensureDraftsSyncedOrAbort\(\{\s*targetItemIds:\s*\[draft\.id\],\s*actionLabel:\s*'AI 补全答案与解析'\s*\}\)/);
    assert.match(wbSrc, /ensureDraftsSyncedOrAbort\(\{\s*targetItemIds:\s*\[draft\.id\],\s*actionLabel:\s*'双模型交叉复核'\s*\}\)/);
    assert.match(wbSrc, /ensureDraftsSyncedOrAbort\(\{\s*targetItemIds:\s*\[draft\.id\],\s*actionLabel:\s*'拆分题目'\s*\}\)/);
    assert.match(wbSrc, /ensureDraftsSyncedOrAbort\(\{[\s\S]*?actionLabel:\s*'合并跨页题目'/);

    // Verify Gemini 3 model sends thinkingLevel (instead of thinkingBudget) + raw inlineData for multi-column/diagram lecture screenshots!
    updateAdminProviderConfig('gemini', {
      enabled: true,
      apiBaseUrl: `${mockAiUrl}/v1beta`,
      apiKey: 'AIzaTestImportGeminiKey',
      defaultModel: 'gemini-3-flash-preview',
      availableModels: ['gemini-3-flash-preview', 'gemini-2.5-flash'],
      studentAllowedModels: ['gemini-3-flash-preview', 'gemini-2.5-flash'],
    });
    const prevGeminiCount = capturedGeminiRequests.length;
    const realPng = buildRealSolidPng(360, 260);
    mockVisionResponseOverride = (_parsed, rawBody) => {
      if (rawBody.includes('二次精校复核')) return null;
      return {
        questions: [
          {
            rawNumber: '1',
            type: 'single_choice',
            stem: '【左栏第1题】设 $A \\times B \\to C$ 且 $\\sqrt{a^2 + b^2} = 5$，下列关于该电路节点电压的说法正确的是？',
            options: ['A. 节点电流代数和为零', 'B. 回路电压不为零', 'C. 阻抗恒为负数', 'D. 功率因数为 0'],
            answer: '',
            answerSource: 'missing',
            candidateAnswerEvidence: '选项 A 旁有教师圈选与对勾，选项 C 上有红叉 ×',
            removedAnnotations: ['红色对勾', '红叉×', '蓝笔圈选', '慕课网水印', '视频播放器进度条'],
            difficulty: 'medium',
            confidence: 0.93,
            typeConfidence: 0.95,
            sourceBbox: [20, 40, 460, 420],
            needsDiagram: true,
            figureBbox: [50, 210, 380, 220],
          },
          {
            rawNumber: '2',
            type: 'short_answer',
            stem: '【右栏第2题】根据所示网络拓扑图与 UML 时序图，分析路由收敛过程并说明对象消息交互顺序。',
            options: [],
            answer: '通过 OSPF 链路状态通告泛洪更新 LSDB，Dijkstra 计算最短路径树。',
            answerSource: 'original_paper',
            removedAnnotations: ['PPT页眉：计算机网络第4章'],
            difficulty: 'hard',
            confidence: 0.91,
            typeConfidence: 0.92,
            sourceBbox: [510, 40, 460, 880],
            needsDiagram: true,
            figureBbox: [530, 320, 420, 480],
          },
        ],
      };
    };

    try {
      const res = await apiReq('POST', '/api/question-import/jobs', {
        token: adminToken,
        body: {
          courseId: courseSchoolAId,
          entryMode: 'image',
          sourceType: 'lecture_slide',
          paperName: 'Gemini3多栏网课截图全要素验收',
          aiCompleteExplanation: false,
          pastedImages: [{ name: 'multicolumn_circuit_uml.png', dataUrl: `data:image/png;base64,${realPng.toString('base64')}` }],
        },
      });
      assert.equal(res.status, 201);
      const detail = await waitForJobSettled(String((res.json.job as Record<string, unknown>).id), adminToken);
      const gCalls = capturedGeminiRequests.slice(prevGeminiCount);
      assert.ok(gCalls.length >= 1);
      const gBody = gCalls[0].body as {
        generationConfig?: { thinkingConfig?: { thinkingLevel?: string; thinkingBudget?: number } };
      };
      assert.ok(
        typeof gBody.generationConfig?.thinkingConfig?.thinkingLevel === 'string',
        `Gemini 3 vision model must send thinkingLevel, got ${JSON.stringify(gBody.generationConfig?.thinkingConfig)}`
      );
      const items = detail.items as Array<Record<string, unknown>>;
      assert.equal(items.length, 2);
      assert.equal(items[0].type, 'single_choice');
      assert.equal(items[1].type, 'short_answer');
      assert.match(String(items[0].stem), /\\times/);
      assert.match(String(items[0].stem), /\\to/);
      assert.match(String(items[0].stem), /\\sqrt\{a\^2 \+ b\^2\}/);
      assert.equal(items[0].answer, '', 'Teacher circle/tick/cross must NOT be trusted as official answer');
      assert.ok(((items[0].extractionMeta as { removedAnnotations?: string[] })?.removedAnnotations || []).length >= 4);
    } finally {
      mockVisionResponseOverride = null;
      updateAdminProviderConfig('gemini', {
        enabled: true,
        apiBaseUrl: `${mockAiUrl}/v1beta`,
        apiKey: 'AIzaTestImportGeminiKey',
        defaultModel: 'gemini-2.5-flash',
        availableModels: ['gemini-2.5-flash'],
        studentAllowedModels: ['gemini-2.5-flash'],
      });
    }
  });
});
