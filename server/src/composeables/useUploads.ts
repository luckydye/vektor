import { createSignal } from "solid-js";
import { api, isUploadAborted } from "#api/client.ts";
import { type ToastAction, useToast } from "./useToast.ts";
import { useOptionalTranslation } from "./useTranslation.ts";

type UploadStatus = "uploading" | "done" | "error";

export interface UploadResult {
  url: string;
  key?: string;
  [key: string]: unknown;
}

interface ActiveUpload {
  id: string;
  filename: string;
  progress: number;
  status: UploadStatus;
}

interface UploadOptions {
  spaceId: string;
  referenceId?: string;
  label?: string;
  progressToast?: boolean;
  errorToast?: boolean;
  onProgress?: (progress: number) => void;
}

interface UploadFileOptions extends UploadOptions {
  /** Aborts the transfer, e.g. when the user removes the attachment. */
  signal?: AbortSignal;
  successToast?: {
    message?: string;
    duration?: number;
    action?: (result: UploadResult) => ToastAction;
  };
}

const [activeUploads, setActiveUploads] = createSignal<ActiveUpload[]>([]);
let nextUploadId = 0;

const reportedFailures = new WeakSet<object>();

function markReported(error: unknown) {
  if (error && typeof error === "object") reportedFailures.add(error);
}

export function reportUploadFailure(error: unknown, filename: string): void {
  if (isUploadAborted(error)) return;

  console.error(`Upload of ${filename} failed`, error);
  if (error && typeof error === "object" && reportedFailures.has(error)) return;

  const message = error instanceof Error ? error.message : String(error);
  const t = useOptionalTranslation();
  useToast().error(`${t("Upload failed")}: ${message}`);
}

export function useUploads() {
  const t = useOptionalTranslation();
  const toast = useToast();

  function track(filename: string): ActiveUpload {
    const entry: ActiveUpload = {
      id: `upload-${++nextUploadId}`,
      filename,
      progress: 0,
      status: "uploading",
    };
    setActiveUploads([...activeUploads(), entry]);
    return entry;
  }

  function patchUpload(id: string, patch: Partial<ActiveUpload>) {
    setActiveUploads(
      activeUploads().map((upload) =>
        upload.id === id ? { ...upload, ...patch } : upload,
      ),
    );
  }

  function untrack(id: string) {
    setActiveUploads(activeUploads().filter((upload) => upload.id !== id));
  }

  function notifyCancelled(toastId: number | null, error: unknown) {
    markReported(error);
    if (toastId == null) return;
    toast.update(
      toastId,
      {
        message: t("Upload cancelled"),
        type: "info",
        progress: undefined,
        cancel: undefined,
      },
      { duration: 2000 },
    );
  }

  function notifyError(toastId: number | null, showError: boolean, error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    if (!showError) {
      if (toastId != null) toast.remove(toastId);
      return;
    }
    const text = `${t("Upload failed")}: ${message}`;
    markReported(error);
    if (toastId != null) {
      toast.update(
        toastId,
        { message: text, type: "error", progress: 1, cancel: undefined },
        { duration: 5000 },
      );
    } else {
      toast.error(text);
    }
  }

  async function uploadFile(
    file: File,
    options: UploadFileOptions,
  ): Promise<UploadResult> {
    const label = options.label ?? file.name ?? "file";
    const showProgress = options.progressToast !== false;
    const showError = options.errorToast !== false;
    const entry = track(label);
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (options.signal?.aborted) abort();
    else options.signal?.addEventListener("abort", abort, { once: true });
    const toastId = showProgress
      ? toast.show(`${t("Uploading")} ${label}`, "info", 0, {
          progress: 0,
          cancel: () => controller.abort(),
        })
      : null;

    try {
      const result = (await api.uploads.post(
        options.spaceId,
        file,
        file.name || label,
        options.referenceId,
        {
          signal: controller.signal,
          onProgress: (progress) => {
            patchUpload(entry.id, { progress });
            if (toastId != null) toast.update(toastId, { progress });
            options.onProgress?.(progress);
          },
        },
      )) as UploadResult;

      patchUpload(entry.id, { progress: 1, status: "done" });
      if (toastId != null) {
        const successToast = options.successToast;
        toast.update(
          toastId,
          {
            message: successToast?.message ?? t("Upload complete"),
            type: "success",
            progress: 1,
            action: successToast?.action?.(result),
            cancel: undefined,
          },
          { duration: successToast?.duration ?? 2000 },
        );
      }
      return result;
    } catch (error) {
      patchUpload(entry.id, { status: "error" });
      if (isUploadAborted(error)) notifyCancelled(toastId, error);
      else notifyError(toastId, showError, error);
      throw error;
    } finally {
      options.signal?.removeEventListener("abort", abort);
      untrack(entry.id);
    }
  }

  async function uploadFiles(
    files: File[],
    options: UploadOptions,
  ): Promise<UploadResult[]> {
    if (files.length === 0) return [];
    if (files.length === 1) return [await uploadFile(files[0], options)];

    const showProgress = options.progressToast !== false;
    const showError = options.errorToast !== false;
    const label = options.label ?? `${files.length} ${t("files")}`;
    const controller = new AbortController();
    const toastId = showProgress
      ? toast.show(`${t("Uploading")} ${label}`, "info", 0, {
          progress: 0,
          cancel: () => controller.abort(),
        })
      : null;

    const progresses = new Array(files.length).fill(0);
    const entries = files.map((file) => track(file.name || "file"));

    const reportAggregate = () => {
      const total = progresses.reduce((sum, value) => sum + value, 0) / files.length;
      if (toastId != null) toast.update(toastId, { progress: total });
      options.onProgress?.(total);
    };

    try {
      const results = await Promise.all(
        files.map(
          (file, index) =>
            api.uploads.post(
              options.spaceId,
              file,
              file.name || "file",
              options.referenceId,
              {
                signal: controller.signal,
                onProgress: (progress) => {
                  progresses[index] = progress;
                  patchUpload(entries[index].id, { progress });
                  reportAggregate();
                },
              },
            ) as Promise<UploadResult>,
        ),
      );

      for (const entry of entries) {
        patchUpload(entry.id, { progress: 1, status: "done" });
      }
      if (toastId != null) {
        toast.update(
          toastId,
          {
            message: t("Upload complete"),
            type: "success",
            progress: 1,
            cancel: undefined,
          },
          { duration: 2000 },
        );
      }
      return results;
    } catch (error) {
      for (const entry of entries) {
        patchUpload(entry.id, { status: "error" });
      }
      if (isUploadAborted(error)) notifyCancelled(toastId, error);
      else notifyError(toastId, showError, error);
      throw error;
    } finally {
      for (const entry of entries) {
        untrack(entry.id);
      }
    }
  }

  return { uploadFile, uploadFiles, activeUploads };
}
