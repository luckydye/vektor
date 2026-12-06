import { AsyncLocalStorage } from "node:async_hooks";

interface Scope {
  cache: Map<string, Promise<unknown>>;
  open: boolean;
}

const storage = new AsyncLocalStorage<Scope>();

export const requestScope = {
  within<R>(handler: () => R): R {
    const scope: Scope = { cache: new Map(), open: true };
    const result = storage.run(scope, handler);
    if (!(result instanceof Promise)) {
      scope.open = false;
      return result;
    }
    return result.finally(() => {
      scope.open = false;
    }) as R;
  },

  async withinResponse(handler: () => Promise<Response>): Promise<Response> {
    const scope: Scope = { cache: new Map(), open: true };
    const close = () => {
      scope.open = false;
    };
    let response: Response;
    try {
      response = await storage.run(scope, handler);
    } catch (error) {
      close();
      throw error;
    }
    if (!response.body) {
      close();
      return response;
    }

    const reader = response.body.getReader();
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await storage.run(scope, () => reader.read());
          if (done) {
            close();
            controller.close();
          } else {
            controller.enqueue(value);
          }
        } catch (error) {
          close();
          controller.error(error);
        }
      },
      cancel(reason) {
        close();
        return reader.cancel(reason);
      },
    });
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  },

  memoize<T>(key: string, compute: () => Promise<T>): Promise<T> {
    const scope = storage.getStore();
    if (!scope?.open) return compute();

    const known = scope.cache.get(key);
    if (known) return known as Promise<T>;

    const pending = compute();
    scope.cache.set(key, pending);
    return pending;
  },

  forget(key: string): void {
    storage.getStore()?.cache.delete(key);
  },

  forgetPrefix(prefix: string): void {
    const scope = storage.getStore();
    if (!scope?.open) return;

    for (const key of scope.cache.keys()) {
      if (key.startsWith(prefix)) scope.cache.delete(key);
    }
  },
};
