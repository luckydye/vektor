import type { R2Bucket, R2Object, R2UploadedPart } from "@cloudflare/workers-types";

function described(object: R2Object, prefix: string) {
  return {
    key: object.key.slice(prefix.length),
    size: object.size,
    uploaded: object.uploaded.getTime(),
    etag: object.etag,
  };
}

/** A folder of an R2 bucket, as the core's `JsBucket` expects it. */
export function bucketFolder(bucket: R2Bucket, prefix: string) {
  return {
    async put(key: string, data: Uint8Array, ifMatch?: string, ifNone?: boolean) {
      const onlyIf = ifMatch
        ? { etagMatches: ifMatch }
        : ifNone
          ? { etagDoesNotMatch: "*" }
          : undefined;
      const stored = await bucket.put(prefix + key, data, { onlyIf });
      return stored?.etag ?? null;
    },

    async get(key: string) {
      const object = await bucket.get(prefix + key);
      return object && new Uint8Array(await object.arrayBuffer());
    },

    async open(key: string, start?: number, end?: number) {
      const range =
        start === undefined || end === undefined
          ? undefined
          : { offset: start, length: end - start + 1 };
      const object = await bucket.get(prefix + key, { range });
      return object?.body.getReader();
    },

    async head(key: string) {
      const object = await bucket.head(prefix + key);
      return object && described(object, prefix);
    },

    async delete(key: string) {
      await bucket.delete(prefix + key);
    },

    async copy(from: string, to: string) {
      const source = await bucket.get(prefix + from);
      if (!source) throw new Error(`There is no object to copy at ${from}`);
      await bucket.put(prefix + to, source.body);
    },

    async list(folder: string, cursor?: string, limit?: number) {
      const page = await bucket.list({ prefix: prefix + folder, cursor, limit });
      return {
        objects: page.objects.map((object) => described(object, prefix)),
        cursor: page.truncated ? page.cursor : null,
      };
    },

    async create_upload(key: string) {
      const upload = await bucket.createMultipartUpload(prefix + key);
      const parts: R2UploadedPart[] = [];
      return {
        async part(number: number, data: Uint8Array) {
          parts.push(await upload.uploadPart(number, data));
        },
        async complete() {
          await upload.complete(parts);
        },
        abort: () => upload.abort(),
      };
    },
  };
}
