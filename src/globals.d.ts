/** Injected by esbuild from package.json "version". */
declare const __HOOSHI_VERSION__: string;

declare module "unpdf" {
  export interface PDFDocumentProxy {
    numPages: number;
    cleanup?(): Promise<void>;
    destroy?(): Promise<void>;
  }
  export function getDocumentProxy(
    source: Uint8Array,
    options?: { isEvalSupported?: boolean; useSystemFonts?: boolean; disableFontFace?: boolean; verbosity?: number },
  ): Promise<PDFDocumentProxy>;
  export function extractText(
    source: Uint8Array | PDFDocumentProxy,
    options?: { pages?: number[]; mergePages?: false },
  ): Promise<{ totalPages: number; text: string[] }>;
}
