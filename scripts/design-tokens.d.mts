export interface CssScanFinding {
  line: number;
  value: string;
}

export interface CssScanResult {
  halfPixelFontSize: CssScanFinding[];
  nonScaleBorderRadius: CssScanFinding[];
  forbiddenHexColor: CssScanFinding[];
}

export interface LegacyStylesRatchet {
  halfPixelFontSize: number;
  nonScaleBorderRadius: number;
  forbiddenHexColor: number;
}

export interface ValidationErrors {
  errors: string[];
}

export interface DesignMdValidationResult {
  tokens: Record<string, unknown>;
  errors: string[];
  warnings: string[];
}

export declare const REPO_ROOT: string;
export declare const DESIGN_MD_PATH: string;
export declare const TOKENS_CSS_PATH: string;
export declare const WEB_UI_SRC_DIR: string;
export declare const LEGACY_STYLES_RATCHET: Readonly<LegacyStylesRatchet>;

export declare function contrastRatio(hexA: string, hexB: string): number | null;
export declare function parseCssAlpha(color: unknown): number | null;
export declare function parseDesignMd(markdown: string): {
  tokens: Record<string, unknown>;
  headings: string[];
  externalRefs: string[];
  errors: string[];
  warnings: string[];
};
export declare function validateDesignMd(markdown: string, repoRoot?: string): DesignMdValidationResult;
export declare function renderTokensCss(tokens: Record<string, unknown>): string;
export declare function scanCssSource(cssText: string): CssScanResult;
export declare function validateCssDesign(
  webUiSrcDir?: string,
  options?: { legacyRatchet?: Partial<LegacyStylesRatchet>; checkTopbarNoDrag?: boolean }
): ValidationErrors;
export declare function scanIconButtonSource(tsxText: string, relPath?: string): string[];
export declare function validateIconButtonLabels(webUiSrcDir?: string): ValidationErrors;
export declare function scanNativeSelectSource(tsxText: string, relPath?: string): string[];
export declare function validateNoNativeSelects(webUiSrcDir?: string): ValidationErrors;
export declare function scanNativeDateInputSource(tsxText: string, relPath?: string): string[];
export declare function validateNoNativeDateInputs(webUiSrcDir?: string): ValidationErrors;
