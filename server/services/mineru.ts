import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { extractMinerUZipWithMedia, type MaterialMediaContext } from './mediaExtractor.ts';

const execFileAsync = promisify(execFile);

const MINERU_BASE = 'https://mineru.net/api/v4';
const MAX_PAGES_PER_CHUNK = 180; // MinerU single-file limit is 200 pages

interface ChunkFile {
  dataId: string;
  fileName: string;
  filePath: string;
  startPage: number;
  endPage: number;
  temp: boolean;
}

async function splitPdfIntoChunksIfNeeded(
  pdfPath: string,
  startPage: number,
  endPage: number,
  totalPages: number,
  tmpDir: string
): Promise<ChunkFile[]> {
  const isFullPdf = startPage <= 1 && endPage >= totalPages;
  const rangeCount = Math.max(1, endPage - startPage + 1);
  if (isFullPdf && rangeCount <= MAX_PAGES_PER_CHUNK) {
    return [
      {
        dataId: 'part_0',
        fileName: 'part_0.pdf',
        filePath: pdfPath,
        startPage: 1,
        endPage: Math.max(1, totalPages),
        temp: false,
      },
    ];
  }

  // Use poppler's pdfseparate + pdfunite (already installed in Docker container) to slice exact page range
  const chunks: ChunkFile[] = [];
  let partIdx = 0;

  for (let start = startPage; start <= endPage; start += MAX_PAGES_PER_CHUNK) {
    const end = Math.min(endPage, start + MAX_PAGES_PER_CHUNK - 1);
    const pageDir = path.join(tmpDir, `pages_${partIdx}`);
    await fs.mkdir(pageDir, { recursive: true });

    await execFileAsync(
      'pdfseparate',
      ['-f', String(start), '-l', String(end), pdfPath, path.join(pageDir, 'p_%05d.pdf')],
      { timeout: 120000 }
    );

    const pageFiles = (await fs.readdir(pageDir))
      .filter((f) => f.endsWith('.pdf'))
      .sort()
      .map((f) => path.join(pageDir, f));

    const chunkOut = path.join(tmpDir, `chunk_${partIdx}.pdf`);
    if (pageFiles.length === 1) {
      await fs.copyFile(pageFiles[0], chunkOut);
    } else if (pageFiles.length > 1) {
      await execFileAsync('pdfunite', [...pageFiles, chunkOut], { timeout: 120000 });
    }

    await fs.rm(pageDir, { recursive: true, force: true }).catch(() => {});

    chunks.push({
      dataId: `part_${partIdx}`,
      fileName: `part_${partIdx}.pdf`,
      filePath: chunkOut,
      startPage: start,
      endPage: end,
      temp: true,
    });
    partIdx += 1;
  }

  return chunks;
}

interface BatchFileUrlResponse {
  code: number;
  msg?: string;
  data?: {
    batch_id: string;
    file_urls: string[];
  };
}

interface ExtractResultItem {
  file_name?: string;
  data_id?: string;
  state: 'waiting-file' | 'pending' | 'running' | 'processing' | 'converting' | 'done' | 'failed';
  err_msg?: string;
  full_zip_url?: string;
  extract_progress?: {
    extracted_pages?: number;
    total_pages?: number;
  };
}

interface BatchResultResponse {
  code: number;
  msg?: string;
  data?: {
    batch_id: string;
    extract_result: ExtractResultItem[];
  };
}

async function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function downloadAndExtractMarkdown(
  zipUrl: string,
  mediaContext?: MaterialMediaContext,
  pageOffset = 0
): Promise<{ markdown: string; mediaCount: number }> {
  const resp = await fetch(zipUrl, { signal: AbortSignal.timeout(120000) });
  if (!resp.ok) {
    throw new Error(`下载 MinerU 解析结果 ZIP 失败 (${resp.status})`);
  }
  const arrayBuf = await resp.arrayBuffer();
  const { markdown, media } = await extractMinerUZipWithMedia(arrayBuf, mediaContext, pageOffset);
  return { markdown, mediaCount: media.length };
}

/**
 * Parse an entire PDF (any length — auto-splits >180 pages into parallel chunks!)
 * using MinerU v4 Cloud GPU Precision API, preserving and persisting all extracted images!
 */
export async function parsePdfWithMinerU(params: {
  pdfPath: string;
  startPage: number;
  endPage: number;
  totalPages: number;
  token: string;
  modelVersion: 'vlm' | 'pipeline';
  mediaContext?: MaterialMediaContext;
  onProgress?: (extractedPages: number, totalPages: number) => void;
  isCancelled?: () => boolean;
}): Promise<string> {
  const { pdfPath, startPage, endPage, totalPages, token, modelVersion, mediaContext, onProgress, isCancelled } = params;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'examcraft-mineru-'));

  try {
    console.log(`[MinerU] Preparing PDF pages ${startPage}..${endPage} of ${totalPages} (model=${modelVersion})`);
    const chunks = await splitPdfIntoChunksIfNeeded(pdfPath, startPage, endPage, totalPages, tmpDir);

    // Step 1: Request presigned upload URLs for all chunks in one batch
    const batchReqBody = {
      enable_formula: true,
      enable_table: true,
      language: 'ch',
      model_version: modelVersion,
      files: chunks.map((c) => ({
        name: c.fileName,
        is_ocr: true,
        data_id: c.dataId,
      })),
    };

    const initResp = await fetch(`${MINERU_BASE}/file-urls/batch`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(batchReqBody),
      signal: AbortSignal.timeout(30000),
    });

    const initJson = (await initResp.json()) as BatchFileUrlResponse;
    if (!initResp.ok || initJson.code !== 0 || !initJson.data?.batch_id || !Array.isArray(initJson.data.file_urls)) {
      throw new Error(`MinerU 申请上传链接失败: ${initJson.msg || `HTTP ${initResp.status}`}`);
    }

    const { batch_id: batchId, file_urls: fileUrls } = initJson.data;
    if (fileUrls.length < chunks.length) {
      throw new Error('MinerU 返回的上传链接数量与分片数不匹配');
    }

    console.log(`[MinerU] Batch ${batchId} created (${chunks.length} chunk(s)), uploading to OSS...`);

    // Step 2: Upload each chunk with raw PUT and NO extra headers (critical for OSS presigned signature!)
    for (let i = 0; i < chunks.length; i++) {
      if (isCancelled?.()) return '';
      const buf = await fs.readFile(chunks[i].filePath);
      const putResp = await fetch(fileUrls[i], {
        method: 'PUT',
        body: new Uint8Array(buf),
        signal: AbortSignal.timeout(180000),
      });
      if (!putResp.ok) {
        const errText = await putResp.text().catch(() => '');
        throw new Error(`上传 PDF 分片 ${i + 1} 到 MinerU 失败 (${putResp.status}): ${errText.slice(0, 200)}`);
      }
      console.log(`[MinerU] Uploaded chunk ${i + 1}/${chunks.length} (${Math.round(buf.length / 1024 / 1024 * 10) / 10} MB)`);
    }

    // Step 3: Poll batch status until all chunks finish
    const maxPolls = 240; // up to ~16 minutes for massive 600-page books
    let results: ExtractResultItem[] = [];

    for (let attempt = 0; attempt < maxPolls; attempt++) {
      if (isCancelled?.()) return '';
      await sleep(attempt < 5 ? 2500 : 4000);

      const pollResp = await fetch(`${MINERU_BASE}/extract-results/batch/${encodeURIComponent(batchId)}`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
        },
        signal: AbortSignal.timeout(20000),
      });

      const pollJson = (await pollResp.json()) as BatchResultResponse;
      if (!pollResp.ok || pollJson.code !== 0 || !pollJson.data?.extract_result) {
        throw new Error(`查询 MinerU 解析进度失败: ${pollJson.msg || `HTTP ${pollResp.status}`}`);
      }

      results = pollJson.data.extract_result;
      let donePages = 0;
      let allFinished = true;
      let failedMsg = '';

      for (const item of results) {
        if (item.state === 'done') {
          const chunkMeta = chunks.find((c) => c.dataId === item.data_id || c.fileName === item.file_name);
          donePages += item.extract_progress?.total_pages || (chunkMeta ? chunkMeta.endPage - chunkMeta.startPage + 1 : 0);
        } else if (item.state === 'failed') {
          failedMsg = item.err_msg || 'MinerU 云端解析失败';
        } else {
          allFinished = false;
          donePages += item.extract_progress?.extracted_pages || 0;
        }
      }

      onProgress?.(Math.min(totalPages, donePages), totalPages);

      if (failedMsg) {
        throw new Error(`MinerU 解析失败: ${failedMsg}`);
      }
      if (allFinished && results.length >= chunks.length) {
        break;
      }
    }

    // Step 4: Download & extract full.md + embedded images for each chunk in original page order
    const mdParts: string[] = [];
    let totalExtractedImages = 0;
    for (const chunk of chunks) {
      const matched = results.find((r) => r.data_id === chunk.dataId || r.file_name === chunk.fileName);
      if (!matched?.full_zip_url) {
        throw new Error(`未获取到分片 ${chunk.fileName} 的解析结果链接`);
      }
      console.log(`[MinerU] Downloading ZIP for ${chunk.fileName}...`);
      const { markdown: md, mediaCount } = await downloadAndExtractMarkdown(
        matched.full_zip_url,
        mediaContext,
        Math.max(0, chunk.startPage - 1)
      );
      totalExtractedImages += mediaCount;
      if (md) mdParts.push(md);
    }

    const combined = mdParts.join('\n\n---\n\n').trim();
    console.log(
      `[MinerU] Batch ${batchId} complete! Total markdown chars: ${combined.length}, preserved images: ${totalExtractedImages}`
    );
    return combined;
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}
