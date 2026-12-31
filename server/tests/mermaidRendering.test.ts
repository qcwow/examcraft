import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  buildMermaidParseCandidates,
  formatMermaidMarkdown,
  normalizeMathDelimitersSafe,
  preprocessMarkdownForRichContent,
  sanitizeMermaidForCompatibility,
  stripOuterMermaidFences,
  truncateMarkdownSafely,
} from '../../src/shared/utils/mermaidUtils.ts';
import { normalizeMermaidReferenceCode } from '../services/llm.ts';

describe('Mermaid Rendering Safety & Compatibility', () => {
  it('1. Streaming preprocessor defers unclosed ```mermaid blocks without touching closed diagrams', () => {
    const partial = '下面给出知识脉络图：\n\n```mermaid\nflowchart LR\n  A["开始"] --> ';
    const during = preprocessMarkdownForRichContent(partial, { streaming: true });
    assert.equal(during.hasUnclosedMermaid, true);
    assert.ok(during.markdown.includes('```mermaid-streaming'));
    assert.ok(during.markdown.trimEnd().endsWith('```'));

    const finished = `${partial}B["结束"]\n\`\`\`\n\n接下来继续流式输出文字...`;
    const afterClose = preprocessMarkdownForRichContent(finished, { streaming: true });
    assert.equal(afterClose.hasUnclosedMermaid, false);
    assert.ok(afterClose.markdown.includes('```mermaid\nflowchart LR'));
    assert.ok(!afterClose.markdown.includes('mermaid-streaming'));

    // Non-streaming mode preserves unclosed mermaid so fallback error card shows raw source
    const staticUnclosed = preprocessMarkdownForRichContent(partial, { streaming: false });
    assert.equal(staticUnclosed.hasUnclosedMermaid, true);
    assert.ok(!staticUnclosed.markdown.includes('mermaid-streaming'));
  });

  it('2. Math delimiter normalizer converts prose LaTeX without corrupting Mermaid or code blocks', () => {
    const input = [
      '公式 \\(E = mc^2\\) 与块级公式 \\[\\int_0^1 x\\,dx\\]。',
      '行内代码 `\\(not math\\)` 保持原样。',
      '```mermaid',
      'flowchart LR',
      '  A["数组 a\\[0\\] 与函数 f\\(x\\)"] --> B["结果"]',
      '```',
      '```cpp',
      '// \\(comment\\) \\[arr\\]',
      'int x = 1;',
      '```',
    ].join('\n');

    const out = normalizeMathDelimitersSafe(input);
    assert.ok(out.includes('$E = mc^2$'));
    assert.ok(out.includes('$$\n\\int_0^1 x\\,dx\n$$'));
    assert.ok(out.includes('`\\(not math\\)`'));
    assert.ok(out.includes('A["数组 a\\[0\\] 与函数 f\\(x\\)"]'));
    assert.ok(out.includes('// \\(comment\\) \\[arr\\]'));
  });

  it('3. formatMermaidMarkdown prevents double ```mermaid wrapping on historical fenced diagrams', () => {
    // Raw code -> wrapped once
    const raw = 'flowchart LR\n  A --> B';
    assert.equal(formatMermaidMarkdown(raw), '```mermaid\nflowchart LR\n  A --> B\n```');

    // Already fenced single diagram (reproduces 56 historical production rows)
    const fenced = '```mermaid\nflowchart LR\n  A1([注册会员])\n  B1([浏览商品])\n  A1 --- B1\n```';
    const formattedSingle = formatMermaidMarkdown(fenced);
    assert.equal(formattedSingle, fenced);
    assert.equal((formattedSingle.match(/```mermaid/g) || []).length, 1);

    // Multi-diagram fenced reference_diagram_code (reproduces prod question 9c965fd5)
    const dualFenced = [
      '```mermaid',
      'sequenceDiagram',
      '  c->>t: 1: 创建事务',
      '```',
      '',
      '```mermaid',
      'flowchart LR',
      '  c(":Client") --- t(":Transaction")',
      '```',
    ].join('\n');
    const formattedDual = formatMermaidMarkdown(dualFenced);
    assert.equal(formattedDual, dualFenced);
    assert.equal((formattedDual.match(/```mermaid/g) || []).length, 2);

    // Bare ``` fence without language tag
    const bare = '```\nflowchart TD\n  A --> B\n```';
    assert.equal(formatMermaidMarkdown(bare), '```mermaid\nflowchart TD\n  A --> B\n```');

    // Backend storage normalizer strips single outer fence but keeps multi-block intact
    assert.equal(normalizeMermaidReferenceCode(fenced), 'flowchart LR\n  A1([注册会员])\n  B1([浏览商品])\n  A1 --- B1');
    assert.equal(normalizeMermaidReferenceCode(dualFenced), dualFenced);
  });

  it('4. truncateMarkdownSafely never cuts a Mermaid fence or $$ math block in half', () => {
    const stemWithDiagram =
      '请根据以下系统结构图分析在线购物核心流程并回答问题：\n\n```mermaid\nflowchart LR\n  A["用户"] --> B["浏览商品"]\n  B --> C["加入购物车"]\n  C --> D["提交订单"]\n  D --> E["支付结算"]\n```\n\n请写出至少 3 个关键用例。';
    const truncated = truncateMarkdownSafely(stemWithDiagram, 90);
    assert.ok(!truncated.includes('```mermaid'), 'must not leave an unclosed mermaid fence in truncated preview');
    assert.ok(truncated.includes('展开查看完整内容'));

    const stemWithMath = '这是一道计算题，设函数满足：\n\n$$\\int_0^{\\infty} e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}$$\n\n请证明上述结论。';
    const truncatedMath = truncateMarkdownSafely(stemWithMath, 35);
    assert.equal((truncatedMath.match(/\$\$/g) || []).length % 2, 0, 'must not leave dangling $$');
  });

  it('5. Compatibility normalizer fixes real production stateDiagram :: error and flowchart label issues while preserving original', () => {
    // Reproduces real production failure q_ref:75214412
    const prodState = [
      'stateDiagram-v2',
      '  [*] --> 打开文件',
      '  打开文件 --> 位置指针在文件尾: ios::ate',
      '  打开文件 --> 位置指针在文件头: 默认',
      '  位置指针在文件尾 --> 任意位置: seekg / seekp',
      '  任意位置 --> [*]',
    ].join('\n');

    const candidates = buildMermaidParseCandidates(prodState);
    assert.equal(candidates.length, 2);
    assert.equal(candidates[0], prodState, 'first candidate must be unmodified original');
    assert.ok(!candidates[1].includes('ios::ate'), 'fallback candidate must replace :: in state transition label');
    assert.ok(candidates[1].includes('ios∶∶ate'));

    // Flowchart unquoted special chars, subgraph parens, Unicode arrow, and outer fence
    const messyFlow = [
      '```mermaid',
      'flowchart TD',
      '  subgraph S1[核心流程(第1步)]',
      '    A[fs.seekg(0, ios::beg)] —> B[读取成功: OK]',
      '  end',
      '  B -->|检查(eof)| C["结束"]',
      '```',
    ].join('\n');
    const cleaned = sanitizeMermaidForCompatibility(messyFlow);
    assert.ok(!cleaned.includes('```'));
    assert.ok(cleaned.includes('subgraph S1["核心流程(第1步)"]'));
    assert.ok(cleaned.includes('A["fs.seekg(0, ios::beg)"] --> B["读取成功: OK"]'));
    assert.ok(cleaned.includes('|"检查(eof)"|'));

    // Sequence diagram semicolon in message
    const seqWithSemicolon = 'sequenceDiagram\n  C->>S: query(a; b)';
    const cleanedSeq = sanitizeMermaidForCompatibility(seqWithSemicolon);
    assert.ok(cleanedSeq.includes('C->>S: query(a； b)'));

    // Flowchart C++ string literals with backslash-escaped quotes (reproduces prod 5f2d96d0 / 9d4cd5a2 / ea367691)
    const cppQuotedFlow = 'flowchart LR\n  A["string line = \\"12,7,25,3\\""] --> B["buf = \\"ab\\""]';
    const cleanedCppFlow = sanitizeMermaidForCompatibility(cppQuotedFlow);
    assert.ok(!cleanedCppFlow.includes('\\"'));
    assert.ok(cleanedCppFlow.includes('#quot;12,7,25,3#quot;'));

    // Single-line escaped newlines
    const escapedNewlines = 'flowchart LR\\n  A["开始"] --> B["结束"]';
    assert.equal(sanitizeMermaidForCompatibility(escapedNewlines), 'flowchart LR\n  A["开始"] --> B["结束"]');
    assert.equal(stripOuterMermaidFences('```mermaid\nflowchart LR\n  A-->B\n```'), 'flowchart LR\n  A-->B');
  });

  it('6. Real mermaid.parse v11 validates fixed stateDiagram-v2 and survives 100 invalid diagrams cleanly', async () => {
    const mermaidMod = await import('mermaid');
    const mermaid = mermaidMod.default;
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      suppressErrorRendering: true,
    });

    const prodState = [
      'stateDiagram-v2',
      '  [*] --> 打开文件',
      '  打开文件 --> 位置指针在文件尾: ios::ate',
      '  位置指针在文件尾 --> [*]',
    ].join('\n');

    const candidates = buildMermaidParseCandidates(prodState);
    // Raw ios::ate must fail Mermaid's Jison grammar parser with a Parse error
    await assert.rejects(
      () => mermaid.parse(candidates[0]),
      /Parse error|Syntax error/i,
      'raw ios::ate stateDiagram should fail Mermaid v11 grammar parse'
    );

    // Compatibility-fixed candidate must NOT throw a Mermaid Parse/Syntax error
    // (in headless Node without a browser DOM, Mermaid's parser succeeds and proceeds to DOMPurify)
    try {
      const fixedOk = await mermaid.parse(candidates[1]);
      assert.ok(Boolean(fixedOk));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      assert.ok(
        !/Parse error|Syntax error|No diagram type/i.test(msg),
        `sanitized stateDiagram should pass Mermaid grammar parse, got: ${msg}`
      );
    }

    // Stress-test 100 invalid diagrams in suppressErrors mode without crashing
    for (let i = 0; i < 100; i++) {
      const bad = `flowchart LR\n  A${i} --> --> [broken(((${i}`;
      const res = await mermaid.parse(bad, { suppressErrors: true });
      assert.equal(res, false);
    }
  });

  it('7. Renderer source code enforces strict security, suppressErrorRendering, isolated sandbox cleanup, and no CSS hiding hack', () => {
    const root = process.cwd();
    const rendererSrc = fs.readFileSync(path.join(root, 'src/shared/utils/mermaidRenderer.ts'), 'utf8');
    const richSrc = fs.readFileSync(path.join(root, 'src/components/RichContent.tsx'), 'utf8');
    const cssSrc = fs.readFileSync(path.join(root, 'src/index.css'), 'utf8');

    assert.ok(rendererSrc.includes('suppressErrorRendering: true'), 'must set suppressErrorRendering: true');
    assert.ok(rendererSrc.includes("securityLevel: 'strict'"), 'must preserve securityLevel: strict');
    assert.ok(rendererSrc.includes('m.parse('), 'must run mermaid.parse before render');
    assert.ok(rendererSrc.includes('data-ec-mermaid-sandbox'), 'must use isolated sandbox container');
    assert.ok(rendererSrc.includes('finally {') && rendererSrc.includes('cleanupMermaidDom('), 'must cleanup temp DOM in finally');
    assert.ok(richSrc.includes('图表生成中'), 'must show streaming placeholder');
    assert.ok(richSrc.includes('图表暂时无法显示'), 'must show concise error fallback');
    assert.ok(richSrc.includes('展开源码') && richSrc.includes('复制源码') && richSrc.includes('重新渲染'), 'must provide expand/copy/retry actions');
    assert.ok(!/error-icon|mermaid.*display\s*:\s*none/i.test(cssSrc), 'must NOT hide Mermaid bomb icons via global CSS');
  });
});
