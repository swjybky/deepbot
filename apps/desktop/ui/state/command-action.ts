import { effect, signal, untracked } from "nsh";
import { dismissFeedback, notify } from "./feedback";
import { requestPending, requestStatus } from "./runtime";

type RequestResult = NonNullable<ReturnType<typeof requestStatus>>;
type FailedRequestResult = Extract<RequestResult, { readonly status: "failed" }>;

/** Tracks a single in-flight sidecar command request with optional success toast and settlement callbacks. */
export function createCommandAction<Meta = string>(options: {
  onSuccess?: (id: string, meta: Meta | undefined) => void;
  onFailure?: (id: string, status: FailedRequestResult, meta: Meta | undefined) => void;
  successMessage?: (meta: Meta | undefined) => string | undefined;
}) {
  const requestId = signal("");
  let currentMeta: Meta | undefined;
  let handledId = "";

  effect(() => {
    const id = requestId();
    if (!id || id === handledId) return;
    const status = requestStatus(id);
    if (!status || status.status === "pending") return;
    handledId = id;
    const meta = currentMeta;
    untracked(() => {
      if (status.status === "succeeded") {
        const message = options.successMessage?.(meta);
        if (message) notify("success", message, id);
        options.onSuccess?.(id, meta);
      } else if (status.status === "failed") {
        options.onFailure?.(id, status, meta);
      }
    });
  });

  return {
    id: () => requestId(),
    pending: () => requestPending(requestId()),
    track(id: string | undefined, meta?: Meta) {
      dismissFeedback(requestId());
      currentMeta = meta;
      if (id) requestId.set(id);
    },
    reset() {
      currentMeta = undefined;
      requestId.set("");
    },
    dismissFailed() {
      const id = requestId();
      if (id && requestStatus(id)?.status === "failed") dismissFeedback(id);
    },
    dismiss() {
      dismissFeedback(requestId());
    },
  };
}
