import { open } from 'node:fs/promises';
import {
  gunzipSync,
  inflateSync,
  brotliDecompressSync,
  zstdDecompressSync,
} from 'node:zlib';

const LIMIT = 8 * 1024 * 1024;
const decompress = {
  gzip: gunzipSync,
  deflate: inflateSync,
  br: brotliDecompressSync,
  zstd: zstdDecompressSync,
};
export async function preview(path, encoding) {
  let file;
  try {
    file = await open(path);
    const { size } = await file.stat();
    if (
      encoding &&
      encoding !== 'identity' &&
      (size > LIMIT || !decompress[encoding])
    ) {
      return { text: '', truncated: true, size };
    }
    const buffer = Buffer.alloc(Math.min(size, LIMIT));
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(
        buffer,
        offset,
        buffer.length - offset,
        offset,
      );
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const data = buffer.subarray(0, offset);
    const decoded =
      encoding && encoding !== 'identity'
        ? decompress[encoding](data, { maxOutputLength: LIMIT })
        : data;
    return { text: decoded.toString('utf8'), truncated: size > LIMIT, size };
  } catch (e) {
    if (e.code === 'ENOENT') return { text: '', truncated: false, size: 0 };
    return { text: '', truncated: true, size: (await file?.stat())?.size || 0 };
  } finally {
    await file?.close();
  }
}
export function parseJSON(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
export function summarize(requestText, responseText) {
  const rq = parseJSON(requestText);
  let output = '',
    model = rq?.model || '',
    inputTokens = null,
    outputTokens = null,
    events = 0;
  function usage(value) {
    if (!value) return;
    inputTokens = value.input_tokens ?? value.prompt_tokens ?? inputTokens;
    outputTokens =
      value.output_tokens ?? value.completion_tokens ?? outputTokens;
  }
  function response(value) {
    if (!value) return;
    model ||= value.model || '';
    usage(value.usage);
    const blocks = Array.isArray(value.content)
      ? value.content
      : Array.isArray(value.output)
        ? value.output.flatMap((i) => i?.content || [])
        : [];
    const content = blocks
      .filter(
        (b) =>
          ['text', 'output_text'].includes(b?.type) &&
          typeof b.text === 'string',
      )
      .map((b) => b.text)
      .join('');
    if (!output)
      output =
        content ||
        value.choices?.[0]?.message?.content ||
        value.output_text ||
        value.error?.message ||
        '';
  }
  const whole = parseJSON(responseText);
  if (whole) response(whole);
  else
    for (const block of responseText.split(/\r?\n\r?\n/)) {
      const data = block
        .split(/\r?\n/)
        .filter((s) => s.startsWith('data:'))
        .map((s) => s.slice(5).replace(/^ /, ''))
        .join('\n');
      if (!data) continue;
      events++;
      const e = parseJSON(data);
      if (!e) continue;
      usage(e.usage);
      usage(e.message?.usage);
      model ||= e.model || e.message?.model || '';
      if (e.type === 'content_block_delta' && e.delta?.type === 'text_delta')
        output += e.delta.text;
      if (e.type === 'response.output_text.delta') output += e.delta || '';
      if (typeof e.choices?.[0]?.delta?.content === 'string')
        output += e.choices[0].delta.content;
      if (e.type === 'response.completed') response(e.response);
      if (e.type === 'error' && !output) output = e.error?.message || '';
    }
  return { model, inputTokens, outputTokens, events, output };
}
