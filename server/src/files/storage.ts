export interface StoredFileInfo {
  key: string;
  size: number;
  updatedAt: Date;
}

export interface ListOptions {
  prefix?: string;
  cursor?: string;
  limit?: number;
}

export interface StoredFileListing {
  files: StoredFileInfo[];
  cursor?: string;
}

export interface StoredFileStat {
  size: number;
  updatedAt: Date;
  etag: string;
}

export interface ByteRange {
  start: number;
  end: number;
}

export type PutCondition = { ifMatch: string } | { ifNoneMatch: true };

export type ConditionalPutResult = { ok: true; etag: string } | { ok: false };

export interface StoredUpload {
  key: string;
  url: string;
  size: number;
}
