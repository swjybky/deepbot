export interface DesktopNotificationPayload {
  title: string;
  subtitle?: string | null;
  body: string;
  tag?: string | null;
  botId?: string | null;
  workId?: string | null;
}

export interface DesktopNotificationResult {
  delivered: boolean;
  backend: string;
  reason?: string | null;
}

export interface DesktopNotificationActivation {
  botId?: string | null;
  workId?: string | null;
}

export interface DesktopNotificationTransport {
  send(payload: DesktopNotificationPayload): Promise<DesktopNotificationResult>;
  nextActivation?: () => Promise<DesktopNotificationActivation | null>;
}

const noopTransport: DesktopNotificationTransport = {
  send: async () => ({ delivered: false, backend: "noop", reason: "unconfigured" }),
};

let transport: DesktopNotificationTransport = noopTransport;
let activationLoopGeneration = 0;

export function setDesktopNotificationTransport(next: DesktopNotificationTransport) {
  transport = next;
  activationLoopGeneration += 1;
}

/**
 * Fire-and-forget safe wrapper around the native OS notification transport.
 * Always resolves (never rejects) so notification failures can never crash the UI or raise toasts.
 */
export async function sendDesktopNotification(
  payload: DesktopNotificationPayload,
): Promise<DesktopNotificationResult> {
  try {
    return await transport.send(payload);
  } catch {
    return { delivered: false, backend: "error", reason: "exception" };
  }
}

export function startDesktopNotificationActivationLoop(
  onActivate: (activation: DesktopNotificationActivation) => void,
): () => void {
  const current = transport;
  const nextActivation = current.nextActivation;
  if (!nextActivation) return () => {};
  const generation = ++activationLoopGeneration;
  let active = true;

  void (async () => {
    while (active && generation === activationLoopGeneration) {
      try {
        const activation = await nextActivation();
        if (!active || generation !== activationLoopGeneration || !activation) break;
        onActivate(activation);
      } catch {
        break;
      }
    }
  })();

  return () => {
    active = false;
  };
}
