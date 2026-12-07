/** The parts of a Lighthouse report this plugin uses. */

export interface Audit {
  id: string;
  title: string;
  description: string;
  score: number | null;
  scoreDisplayMode: string;
  numericValue?: number;
  displayValue?: string;
  metricSavings?: Partial<Record<'LCP' | 'TBT' | 'CLS' | 'FCP' | 'INP', number>>;
  details?: {
    type: string;
    items?: Item[];
    overallSavingsBytes?: number;
    overallSavingsMs?: number;
  };
}

export interface Item {
  url?: string;
  totalBytes?: number;
  wastedBytes?: number;
  wastedMs?: number;
  subItems?: { items: { source?: string; location?: { original?: { file: string; line?: number } } }[] };
}

export interface Report {
  lighthouseVersion: string;
  finalDisplayedUrl?: string;
  runtimeError?: { code: string; message: string };
  configSettings: { formFactor: string; throttlingMethod: string };
  audits: Record<string, Audit>;
  categories: { performance: { score: number | null; auditRefs: { id: string; group?: string }[] } };
}
