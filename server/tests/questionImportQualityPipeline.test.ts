import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'examcraft-import-quality-'));
process.env.EXAMCRAFT_DATA_DIR = tmpDataDir;

const { db, nowIso } = await import('../db.ts');
const { cropPngBuffer, decodePngBuffer, encodeRawPixelsToPngBuffer } = await import(
  '../modules/question-import/importImageUtil.ts'
);
const {
  buildWholePaperRecognitionOverview,
  checkQuestionNumberContinuity,
  detectQuestionMergeAnomaly,
  extractOptionsFromBlock,
  mergeCrossPageContinuationItems,
  normalizeChoiceQuestionOptions,
  PAPER_EXTRACT_SYSTEM_PROMPT,
  scoreExtractionCandidateQuality,
  segmentExamTextDeterministically,
} = await import('../modules/question-import/importExtractor.service.ts');
const {
  createImportJobForUser,
  getImportJobDetailForUser,
  reRecognizeJobRegionForUser,
  resplitChoiceOptionsForItemForUser,
  runImportJobPipeline,
  updateImportItemForUser,
} = await import('../modules/question-import/importJob.service.ts');
const { publishImportJobItemsByAdmin } = await import('../modules/question-import/importPublish.service.ts');
const { resolveSafeMediaAbsolutePath } = await import('../services/questionMedia.service.ts');

const now = nowIso();
db.prepare(
  `INSERT INTO users (id, username, display_name, role, password_hash, is_active, created_at, updated_at)
   VALUES ('u_imp_admin', 'imp_admin', 'Admin', 'admin', 'hash', 1, ?, ?)`
).run(now, now);
db.prepare(
  `INSERT INTO courses (id, name, school, visibility, exam_blueprint, created_at, updated_at)
   VALUES ('c_imp_cn', '数字通讯与计算机网络', '山西大学', 'public', '{}', ?, ?)`
).run(now, now);

const adminUser: any = {
  id: 'u_imp_admin',
  username: 'imp_admin',
  displayName: 'Admin',
  role: 'admin',
  isActive: true,
};

after(() => {
  fs.rmSync(tmpDataDir, { recursive: true, force: true });
});

describe('Question Import Quality Pipeline — Pure-Node Image Crop, Option Normalization, Whole-Paper Index & 2023计网A Regression', () => {
  it('1. Pure-Node PNG encoder/decoder/cropper works with zero external Python/Pillow binaries', () => {
    // Build a 100x80 RGB image with a distinct colored region at [20..60, 10..50]
    const w = 100;
    const h = 80;
    const pixels = new Uint8Array(w * h * 3);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const off = (y * w + x) * 3;
        const inside = x >= 20 && x < 60 && y >= 10 && y < 50;
        pixels[off] = inside ? 220 : 30;
        pixels[off + 1] = inside ? 40 : 120;
        pixels[off + 2] = inside ? 80 : 200;
      }
    }
    const pngBuf = encodeRawPixelsToPngBuffer(pixels, w, h, 3);
    assert.equal(pngBuf[0], 0x89);
    assert.equal(pngBuf[1], 0x50);

    const cropped = cropPngBuffer(pngBuf, 20, 10, 40, 40);
    assert.ok(cropped && cropped.length > 64, 'Cropped PNG must be valid');
    const decoded = decodePngBuffer(cropped);
    assert.ok(decoded, 'Cropped PNG must decode cleanly');
    assert.equal(decoded.width, 40);
    assert.equal(decoded.height, 40);
    assert.equal(decoded.channels, 3);
    assert.equal(decoded.pixels[0], 220);
    assert.equal(decoded.pixels[1], 40);
    assert.equal(decoded.pixels[2], 80);
  });

  it('2. Deterministic choice option parser & normalizer splits glued/full-width/no-space options while protecting code/IPs/letters', () => {
    const cases: Array<{ raw: string; expectedStem: string; expectedOpts: string[] }> = [
      {
        raw: '无屏蔽双绞线共有（ ）芯\nA. 8 B.4 C.6 D.12',
        expectedStem: '无屏蔽双绞线共有（ ）芯',
        expectedOpts: ['A. 8', 'B. 4', 'C. 6', 'D. 12'],
      },
      {
        raw: '测试全角点号与无空格\nA．8 B．4 C．6 D．12',
        expectedStem: '测试全角点号与无空格',
        expectedOpts: ['A. 8', 'B. 4', 'C. 6', 'D. 12'],
      },
      {
        raw: '测试顿号混排\nA、8 B、4 C、6 D、12',
        expectedStem: '测试顿号混排',
        expectedOpts: ['A. 8', 'B. 4', 'C. 6', 'D. 12'],
      },
      {
        raw: '测试右括号混排\nA) 8 B) 4 C) 6 D) 12',
        expectedStem: '测试右括号混排',
        expectedOpts: ['A. 8', 'B. 4', 'C. 6', 'D. 12'],
      },
      {
        raw: '（）存在“碰撞”问题\nA．CDMA B. TDMA C. CSMA/CD协议 D.ARP',
        expectedStem: '（）存在“碰撞”问题',
        expectedOpts: ['A. CDMA', 'B. TDMA', 'C. CSMA/CD协议', 'D. ARP'],
      },
      {
        raw: '主机A 向路由器A 发送分组，协议版本 v2.1 与地址 10.0.0.4：\nA. 主机A直接发送 B. 经过路由器A转发 C. 丢弃分组',
        expectedStem: '主机A 向路由器A 发送分组，协议版本 v2.1 与地址 10.0.0.4：',
        expectedOpts: ['A. 主机A直接发送', 'B. 经过路由器A转发', 'C. 丢弃分组'],
      },
      {
        raw: '支持五选项不强行补或删\nA. 甲 B. 乙 C. 丙 D. 丁 E. 戊',
        expectedStem: '支持五选项不强行补或删',
        expectedOpts: ['A. 甲', 'B. 乙', 'C. 丙', 'D. 丁', 'E. 戊'],
      },
    ];

    for (const c of cases) {
      const res = extractOptionsFromBlock(c.raw);
      assert.equal(res.stem, c.expectedStem, `Stem mismatch for: ${c.raw}`);
      assert.deepEqual(res.options, c.expectedOpts, `Options mismatch for: ${c.raw}`);
    }

    // Glued single-element AI options array -> split cleanly
    const gluedAi = normalizeChoiceQuestionOptions({
      type: 'single_choice',
      stem: '无屏蔽双绞线共有（ ）芯',
      options: ['A. 8 B.4 C.6 D.12'],
    });
    assert.equal(gluedAi.changed, true);
    assert.deepEqual(gluedAi.options, ['A. 8', 'B. 4', 'C. 6', 'D. 12']);

    // Empty options with options inside stem -> extracted cleanly and removed from stem
    const embeddedStem = normalizeChoiceQuestionOptions({
      type: 'single_choice',
      stem: '主机上设置DNS的作用是（）\nA.实现NAT B.解析域名对应的IP地址 C.划分子网 D.划分VLAN',
      options: [],
    });
    assert.equal(embeddedStem.stem, '主机上设置DNS的作用是（）');
    assert.deepEqual(embeddedStem.options, ['A. 实现NAT', 'B. 解析域名对应的IP地址', 'C. 划分子网', 'D. 划分VLAN']);

    // Duplicate A..B option sequence flags suspectedQuestionMerge
    const merged = detectQuestionMergeAnomaly({
      type: 'single_choice',
      rawNumber: '12',
      sectionTitle: '一、选择题',
      stem: '运输层的端口是一种（）',
      options: [
        'A. 主机的数字标识',
        'B. 交换机上的接口',
        'C. 路由器上的接口',
        'D. 进程的数字标识\n13.FTP服务默认使用（）\nA. TCP 21端口 B. UDP 80端口',
      ],
    });
    assert.equal(merged.suspected, true);
  });

  it('3. Whole-paper indexing handles section numbering resets, "B.解析域名" false-explanation trap, cross-page merges, and continuity checks', () => {
    const syntheticExam = `
一．选择题（共30分）
14.（）协议被用于测试网络连通性
A. DHCP B.IGMP C.SMTP D.ICMP
15. 主机上设置DNS的作用是（）
A.实现NAT B.解析域名对应的IP地址 C.划分子网 D.划分VLAN
二、综合题（共 70 分）
1.（10 分）在如下图所示的网络中，网桥按照自学习算法处理收到的帧。
2. （10 分）IP 地址块为 191.162.1.0/24，试将其划分成两个同等大小的子网。
4.（10 分）RIP 路由协议算法分析：假定路由器 A 的路由表有如下项目（这三列分别表示“目的网络”、“距离”和“下一跳路由器”）
N3 2 B
N7 8 F
<!-- PAGE 2 -->
N8 4 F
现在 A 收到从 B 发来的路由信息（这两列分别表示“目的网络”“距离”）：
N3 4
N4 8
试求出路由器 A 更新后的路由表。
6（10 分）设发送端为 A，接收端为 B，问：
1).此时可以明确 B 已经收到的分组是哪些？
2).在下一次收到 B 的确认之前 A 还能够继续发送哪些分组？
`.trim();

    const extracted = segmentExamTextDeterministically({ rawText: syntheticExam });
    // Should produce: Choice 14, 15 + Comprehensive 1, 2, 4 (merged across p1+p2), 6 (with 2 sub-questions)
    assert.equal(extracted.length, 6);
    const q15 = extracted.find((q) => q.sectionTitle.includes('选择') && q.rawNumber === '15')!;
    assert.ok(q15, 'Choice 15 must exist');
    assert.equal(q15.stem, '主机上设置DNS的作用是（）');
    assert.deepEqual(q15.options, ['A. 实现NAT', 'B. 解析域名对应的IP地址', 'C. 划分子网', 'D. 划分VLAN']);

    const comp4 = extracted.find((q) => q.sectionTitle.includes('综合') && q.rawNumber === '4')!;
    assert.ok(comp4, 'Comprehensive 4 must exist');
    assert.deepEqual(comp4.sourcePages, [1, 2]);
    assert.equal(comp4.extractionMeta?.crossPageMerged, true);
    assert.ok(comp4.stem.includes('| 目的网络 | 距离 | 下一跳路由器 |'));
    assert.ok(comp4.stem.includes('| N8 | 4 | F |'));
    assert.ok(comp4.stem.includes('| 目的网络 | 距离 |'));

    const comp6 = extracted.find((q) => q.sectionTitle.includes('综合') && q.rawNumber === '6')!;
    assert.ok(comp6, 'Comprehensive 6 without dot ("6（10 分）") must be extracted');
    assert.equal(comp6.subQuestions.length, 2);

    // Continuity check catches missing Comprehensive #3 and #5 AND Choice #1..13 if starting near 1
    const cont = checkQuestionNumberContinuity(extracted);
    assert.ok(cont.missingNumbers.includes('二、综合题#3'));
    assert.ok(cont.missingNumbers.includes('二、综合题#5'));

    // Cross-page continuation merger for vision page-by-page results
    const mergedVision = mergeCrossPageContinuationItems([
      {
        rawNumber: '4',
        sectionTitle: '二、综合题',
        type: 'calculation',
        stem: '路由器A路由表前半段',
        options: [],
        answer: '',
        answerSource: 'missing',
        originalAnswer: '',
        explanation: '',
        scoringRubric: [],
        subQuestions: [],
        sharedMaterial: '',
        difficulty: 'hard',
        paperScore: 10,
        sourcePage: 1,
        kpHints: [],
        aiModel: 'gemini',
        issues: [],
      },
      {
        rawNumber: '4（续）',
        sectionTitle: '二、综合题',
        type: 'calculation',
        stem: '（接第 1 页第 4 题）N8 4 F 续表内容',
        options: [],
        answer: '',
        answerSource: 'missing',
        originalAnswer: '',
        explanation: '',
        scoringRubric: [],
        subQuestions: [],
        sharedMaterial: '',
        difficulty: 'hard',
        paperScore: null,
        sourcePage: 2,
        kpHints: [],
        aiModel: 'gemini',
        issues: [],
      },
    ]);
    assert.equal(mergedVision.length, 1);
    assert.deepEqual(mergedVision[0].sourcePages, [1, 2]);
    assert.ok(mergedVision[0].stem.includes('N8 4 F 续表内容'));

    // Multi-dimensional candidate scorer prefers clean options over glued/merged candidate
    const cleanScore = scoreExtractionCandidateQuality([
      { rawNumber: '1', sectionTitle: '一、选择题', type: 'single_choice', stem: 'Q1', options: ['A. 1', 'B. 2', 'C. 3', 'D. 4'] },
      { rawNumber: '2', sectionTitle: '一、选择题', type: 'single_choice', stem: 'Q2', options: ['A. 1', 'B. 2', 'C. 3', 'D. 4'] },
    ]);
    const brokenScore = scoreExtractionCandidateQuality([
      { rawNumber: '1', sectionTitle: '一、选择题', type: 'single_choice', stem: 'Q1', options: ['A. 1 B. 2 C. 3 D. 4'] },
      { rawNumber: '2', sectionTitle: '一、选择题', type: 'single_choice', stem: 'Q2\n二、综合题\n1.（10分）...', options: [] },
    ]);
    assert.ok(cleanScore.totalScore > brokenScore.totalScore);
    assert.ok(PAPER_EXTRACT_SYSTEM_PROMPT.includes('【选择题识别规则】'));
    assert.ok(PAPER_EXTRACT_SYSTEM_PROMPT.includes('【综合题识别规则】'));
    assert.ok(PAPER_EXTRACT_SYSTEM_PROMPT.includes('【图表识别规则】'));
  });

  it('4. REAL 2023计网A.pdf end-to-end regression: 22/22 questions, 15/15 4-option choices, Q4 cross-page merged, Q1/Q3/Q5 diagrams bound, edit/save/re-recognize/publish verified', async () => {
    const samplePdfPath = '/Users/qcw/.gemini/antigravity/brain/c14f48c6-a492-4bca-8b7a-0732a5b1a419/scratch/samples/2023计网A.pdf';
    if (!fs.existsSync(samplePdfPath)) {
      // Skip only in clean CI environments without the private regression PDF fixture
      return;
    }

    const stat = fs.statSync(samplePdfPath);
    const { job } = await createImportJobForUser({
      user: adminUser,
      courseId: 'c_imp_cn',
      entryMode: 'file',
      sourceType: 'past_exam',
      examYear: '2023',
      paperName: '山西大学 2023 级《数字通讯与计算机网络》试卷（A）',
      paperVariant: 'A',
      hasAnswer: false,
      autoStart: false,
      uploadedFiles: [
        {
          role: 'paper',
          originalName: '2023计网A.pdf',
          mimeType: 'application/pdf',
          fileSize: stat.size,
          storagePath: samplePdfPath,
          sortOrder: 0,
        },
      ],
    });

    await runImportJobPipeline(job.id, adminUser);
    const detail = getImportJobDetailForUser(adminUser, job.id);

    // 1. Exact total: 15 choices + 7 comprehensive = 22 independent questions
    assert.equal(detail.items.length, 22);
    const overview = detail.job.stats.paperOverview;
    assert.ok(overview);
    assert.equal(overview.anomalies.length, 0);
    assert.equal(overview.sections.length, 2);
    assert.equal(overview.sections[0].extractedCount, 15);
    assert.equal(overview.sections[1].extractedCount, 7);

    // 2. Choice questions 1..15 continuous & ALL 15 have 4 clean options
    const choices = detail.items.filter((i) => i.sectionTitle.includes('选择'));
    assert.equal(choices.length, 15);
    assert.deepEqual(
      choices.map((c) => c.rawNumber),
      Array.from({ length: 15 }, (_, k) => String(k + 1))
    );
    for (const c of choices) {
      assert.equal(c.options.length, 4, `Choice #${c.rawNumber} must have 4 options, got ${JSON.stringify(c.options)}`);
      assert.equal(c.answerSource, 'missing', `Choice #${c.rawNumber} has no paper answer -> must remain missing`);
    }

    // 3. Choice #5 exact options [8, 4, 6, 12]
    const q5 = choices.find((c) => c.rawNumber === '5')!;
    assert.deepEqual(q5.options, ['A. 8', 'B. 4', 'C. 6', 'D. 12']);

    // 4. Choice #15 ONLY DNS stem + 4 DNS options (no comprehensive bleed)
    const q15 = choices.find((c) => c.rawNumber === '15')!;
    assert.ok(q15.stem.length < 40 && q15.stem.includes('DNS'));
    assert.deepEqual(q15.options, ['A. 实现NAT', 'B. 解析域名对应的IP地址', 'C. 划分子网', 'D. 划分VLAN']);

    // 5. Comprehensive 1..7 independent
    const comps = detail.items.filter((i) => i.sectionTitle.includes('综合'));
    assert.equal(comps.length, 7);
    assert.deepEqual(
      comps.map((c) => c.rawNumber),
      ['1', '2', '3', '4', '5', '6', '7']
    );

    // 6. Comprehensive #4 merged across pages 1 & 2 with both routing tables
    const comp4 = comps.find((c) => c.rawNumber === '4')!;
    assert.deepEqual(comp4.extractionMeta?.sourcePages, [1, 2]);
    assert.equal(comp4.extractionMeta?.crossPageMerged, true);
    assert.ok(comp4.stem.includes('N3') && comp4.stem.includes('N7') && comp4.stem.includes('N8') && comp4.stem.includes('N4'));

    // 7. Comprehensive #1, #3, #5 all have real persistent PNG images attached & readable on disk
    for (const num of ['1', '3', '5']) {
      const target = comps.find((c) => c.rawNumber === num)!;
      assert.ok(target.mediaItems.length >= 1, `Comprehensive #${num} must have its diagram attached`);
      const matRow = db
        .prepare('SELECT storage_path FROM material_media WHERE id = ?')
        .get(target.mediaItems[0].materialMediaId || '') as { storage_path: string } | undefined;
      assert.ok(matRow, `material_media record must exist for Comprehensive #${num}`);
      const absPath = resolveSafeMediaAbsolutePath(matRow.storage_path);
      assert.ok(fs.existsSync(absPath), `Media PNG file must exist on disk for Comprehensive #${num}`);
      assert.ok(decodePngBuffer(fs.readFileSync(absPath)), `Media file for Comprehensive #${num} must decode as valid PNG`);
    }

    // 8. Resplit API + Human edit protection during targeted re-recognize + Publish to isolated test bank & past paper template
    const q5Updated = updateImportItemForUser(adminUser, q5.id, {
      answer: 'A',
      answerSource: 'human_verified',
      saveMode: 'manual',
    });
    assert.equal(q5Updated.answer, 'A');
    const resplitNoop = resplitChoiceOptionsForItemForUser(adminUser, q5.id);
    assert.equal(resplitNoop.changed, false);

    // Re-recognize MUST preserve human-verified Q5 and NEVER duplicate questions!
    const reRec = await reRecognizeJobRegionForUser(adminUser, job.id, { onlyAnomalous: true, previewOnly: false });
    assert.ok(reRec.preservedHumanCount >= 1);
    const afterReRec = getImportJobDetailForUser(adminUser, job.id);
    assert.equal(afterReRec.items.length, 22);
    assert.equal(afterReRec.items.find((i) => i.id === q5.id)?.answer, 'A');

    // Fill answers on Q5 and Comprehensive #1 (with diagram) and publish both to test bank + paper template
    const comp1 = comps.find((c) => c.rawNumber === '1')!;
    updateImportItemForUser(adminUser, comp1.id, {
      answer: '按网桥自学习算法更新转发表，并登记时间戳用于条目老化。',
      answerSource: 'human_verified',
      saveMode: 'manual',
    });
    const pub = publishImportJobItemsByAdmin({
      admin: adminUser,
      jobId: job.id,
      itemIds: [q5.id, comp1.id],
      publishMode: 'bank_and_paper',
    });
    assert.equal(pub.publishedCount, 2);
    assert.ok(pub.publishedTemplateId, 'Past paper template must be created on bank_and_paper publish');

    // Verify published Comprehensive #1 carries its real diagram into `question_media` for drill/exam display!
    const pubComp1 = getImportJobDetailForUser(adminUser, job.id).items.find((i) => i.id === comp1.id)!;
    assert.ok(pubComp1.publishedQuestionId);
    const qMediaRows = db
      .prepare('SELECT id, storage_path FROM question_media WHERE question_id = ?')
      .all(pubComp1.publishedQuestionId) as Array<{ id: string; storage_path: string }>;
    assert.ok(qMediaRows.length >= 1, 'Published Comprehensive #1 must have question_media linked for drill view');
  });
});
