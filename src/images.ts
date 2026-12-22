// Image sniffing and safety checks for attachments (no vscode dependency, unit-tested in test/).

export const MAX_IMAGE_BYTES = 15 * 1024 * 1024; // 15 MB raw input cap
export const MAX_IMAGE_DIM = 8192;
export const MAX_IMAGE_PIXELS = 32_000_000; // 32 megapixels (blocks pixel-flood bombs)

/** Image type from the file's first bytes; undefined when it is not an image the vision APIs take. */
export function sniffImage(b: Uint8Array): string | undefined {
  const at = (...bytes: number[]) => bytes.every((v, i) => b[i] === v);
  if (b.length >= 8 && at(0x89, 0x50, 0x4e, 0x47)) return "png";
  if (b.length >= 3 && at(0xff, 0xd8, 0xff)) return "jpeg";
  if (b.length >= 4 && at(0x47, 0x49, 0x46, 0x38)) return "gif";
  if (b.length >= 12 && at(0x52, 0x49, 0x46, 0x46) && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return "webp";
  return undefined;
}

/** False when image header dimensions exceed safe anti-pixel-bomb limits. */
export function isSafeImageDimensions(dims?: { width: number; height: number }): boolean {
  if (!dims) return true;
  return (
    dims.width > 0 &&
    dims.height > 0 &&
    dims.width <= MAX_IMAGE_DIM &&
    dims.height <= MAX_IMAGE_DIM &&
    dims.width * dims.height <= MAX_IMAGE_PIXELS
  );
}

/** data: URL of image bytes, or undefined for anything that is not an image the vision APIs take. */
export function imageDataUrl(bytes: Uint8Array): string | undefined {
  if (bytes.length > MAX_IMAGE_BYTES) return undefined;
  const kind = sniffImage(bytes);
  return kind ? `data:image/${kind};base64,${Buffer.from(bytes).toString("base64")}` : undefined;
}

/** A user message from a conversation saved before images travelled as image parts. */
export interface LegacyMessage {
  context?: string[];
  apiContent?: string;
  images?: string[];
  /** what the user typed; the fallback when the stored context was cut off mid-image */
  content?: string;
}

/**
 * Pull image blocks out of `<context>` text pasted into the prompt by older versions: the PNG bytes were
 * useless to the model, so they are dropped and replaced by the path of the image file they came from.
 * Everything else in the context (code, files, selection) stays exactly as it was.
 * `resolve` maps a context label to the existing file that holds that image, or undefined.
 */
export function splitLegacyImages(m: LegacyMessage, resolve: (label: string) => string | undefined): { apiContent: string; images: string[] } | undefined {
  if (m.images?.length || !m.apiContent || !m.context?.length) return undefined;
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const context = m.apiContent.match(/^<context>\n([\s\S]*?)\n<\/context>\n\n([\s\S]*)$/);
  // stored long conversations cut the context off mid-image (no closing tag): the user's question lives in `content`
  if (!context) {
    if (!m.content || !m.apiContent.startsWith("<context>\nFile: ")) return undefined;
    const images = m.context
      .filter((label) => /\.(png|jpe?g|gif|webp)$/i.test(label))
      .map((label) => m.apiContent!.match(new RegExp(`File: ([^\\n]*${esc(label)})\\n`))?.[1])
      .map((p) => (p ? resolve(p) : undefined))
      .filter((f): f is string => !!f);
    return images.length ? { apiContent: m.content, images } : undefined;
  }
  let rest = context[1];
  const images: string[] = [];
  for (const label of m.context) {
    if (!/\.(png|jpe?g|gif|webp)$/i.test(label)) continue;
    // 3+ backticks, possibly never closed: the stored text is truncated past 120k characters
    const block = rest.match(new RegExp(`File: ([^\\n]*${esc(label)})\\n(\`{3,})[\\s\\S]*?(?:\\2\\n?|$)`));
    if (!block) continue;
    const file = resolve(block[1]);
    if (!file) continue;
    images.push(file);
    rest = rest.replace(block[0], "");
  }
  if (!images.length) return undefined;
  rest = rest.trim();
  return { apiContent: rest ? `<context>\n${rest}\n</context>\n\n${context[2]}` : context[2], images };
}
