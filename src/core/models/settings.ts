export type ExportFormat = 'pdf' | 'markdown' | 'html' | 'json' | 'zip';

export type PdfTemplate = 'classic' | 'academic' | 'compact' | 'developer';

export type PdfPageSize = 'a4' | 'letter';

export type PdfOrientation = 'portrait' | 'landscape';

export type ImageQuality = 'original' | 'high' | 'medium';

export type BranchScope = 'active' | 'all';

export type MessageRoleFilter = 'all' | 'assistant' | 'user';

export interface ExportSettings {
  formats: ExportFormat[];
  pdf: {
    template: PdfTemplate;
    pageSize: PdfPageSize;
    orientation: PdfOrientation;
    fontSizePt: number;
    marginMm: number;
    includeTimestamps: boolean;
    generateToc: boolean;
    includeCitations: boolean;
    includeImages: boolean;
    imageQuality: ImageQuality;
    includeMessageNumbers: boolean;
    compactLayout: boolean;
  };
  markdown: {
    includeFrontmatter: boolean;
    includeTimestamps: boolean;
    includeCitations: boolean;
  };
  html: {
    standalone: boolean;
    defaultTheme: 'light' | 'dark';
    includeSearch: boolean;
    includeToc: boolean;
  };
  advanced: {
    branchScope: BranchScope;
    roleFilter?: MessageRoleFilter;
    includedMessageIds?: string[];
    excludedMessageIds?: string[];
    includeAttachments: boolean;
    includeSourceMetadata: boolean;
    chunkSizeMessages: number;
    singleCompileThresholdMessages: number;
    allowEmptyExport?: boolean;
  };
}

export const DEFAULT_EXPORT_SETTINGS: ExportSettings = {
  formats: ['pdf'],
  pdf: {
    template: 'classic',
    pageSize: 'a4',
    orientation: 'portrait',
    fontSizePt: 10.5,
    marginMm: 18,
    includeTimestamps: true,
    generateToc: true,
    includeCitations: true,
    includeImages: true,
    imageQuality: 'high',
    includeMessageNumbers: true,
    compactLayout: false,
  },
  markdown: {
    includeFrontmatter: true,
    includeTimestamps: true,
    includeCitations: true,
  },
  html: {
    standalone: true,
    defaultTheme: 'light',
    includeSearch: true,
    includeToc: true,
  },
  advanced: {
    branchScope: 'active',
    includeAttachments: true,
    includeSourceMetadata: true,
    chunkSizeMessages: 80,
    singleCompileThresholdMessages: 600,
  },
};
