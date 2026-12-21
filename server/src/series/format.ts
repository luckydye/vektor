export type SeriesValue = number | string | boolean | null;

export interface SeriesPoint {
  ts: number;
  type: string;
  fields: Record<string, SeriesValue>;
}
