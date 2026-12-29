import { effect, Scroll, signal, untracked, windowSize } from "nsh";
import type {
  BloubExpressionId,
  BloubMaterialId,
  BloubViewId,
} from "../../../../../packages/agent/src/protocol";
import { BotAvatarEditor, Button, Modal, ModalFooter, ModalHeader, type BotAvatarMode } from "../../components";
import type { RuntimeBot } from "../../state/runtime";
import { resolveBotBloub, type BloubPhase1MaterialId } from "../../theme/avatar";

export interface BotAvatarPatch {
  shape?: string;
  color?: string;
  avatarExpression?: BloubExpressionId | null;
  avatarMaterial?: BloubMaterialId | null;
  avatarView?: BloubViewId | null;
  avatarImage?: string | null;
}

export function BotAvatarModal(props: {
  open: boolean;
  bot: RuntimeBot | undefined;
  onUpdate: (patch: BotAvatarPatch) => void;
  onClose: () => void;
}) {
  const mode = signal<BotAvatarMode>("builtin");
  let lastSessionKey = "";

  effect(() => {
    const bot = props.bot;
    const key = props.open && bot ? `${bot.id}:${Boolean(bot.avatarImage)}` : "";
    if (!props.open) {
      lastSessionKey = "";
      return;
    }
    if (bot && key !== lastSessionKey) {
      lastSessionKey = key;
      untracked(() => mode.set(bot.avatarImage ? "image" : "builtin"));
    }
  });

  return (
    <Modal
      open={props.open && !!props.bot}
      onClose={props.onClose}
      width={Math.min(560, windowSize().width - 32)}
      height={Math.min(640, windowSize().height - 32)}
      feedbackWithinCard
      testID="bot-avatar-modal"
    >
      <ModalHeader title={`${props.bot?.name ?? ""} · 形象工坊`} onClose={props.onClose} />
      <If when={props.bot}>
        {(bot) => {
          const resolved = () => resolveBotBloub(bot());
          const editorMaterial = (): BloubPhase1MaterialId => {
            const mat = resolved().material;
            return mat === "sticker" || mat === "matrix" ? mat : "flat";
          };
          return (
            <>
              <Scroll class="min-h-0 flex-1" contentClass="px-6 py-5" testID="bot-avatar-modal-body">
                <BotAvatarEditor
                  layout="panel"
                  testIdPrefix="bot-config"
                  mode={mode()}
                  onModeChange={(next) => mode.set(next)}
                  shape={resolved().shape}
                  onShapeChange={(shape) => {
                    mode.set("builtin");
                    props.onUpdate({ shape, ...(bot().avatarImage ? { avatarImage: null } : {}) });
                  }}
                  expression={resolved().expression}
                  onExpressionChange={(avatarExpression) => {
                    mode.set("builtin");
                    props.onUpdate({ avatarExpression, ...(bot().avatarImage ? { avatarImage: null } : {}) });
                  }}
                  material={editorMaterial()}
                  onMaterialChange={(avatarMaterial) => {
                    mode.set("builtin");
                    props.onUpdate({ avatarMaterial, ...(bot().avatarImage ? { avatarImage: null } : {}) });
                  }}
                  color={bot().color}
                  onColorChange={(color) => props.onUpdate({ color })}
                  onRandomize={(next) => {
                    mode.set("builtin");
                    props.onUpdate({
                      shape: next.shape,
                      color: next.color,
                      avatarExpression: next.expression,
                      avatarMaterial: next.material,
                      ...(bot().avatarImage ? { avatarImage: null } : {}),
                    });
                  }}
                  image={bot().avatarImage}
                  onImageSelect={(avatarImage) => {
                    mode.set("image");
                    props.onUpdate({ avatarImage });
                  }}
                  onResetBuiltin={() => {
                    mode.set("builtin");
                    props.onUpdate({ avatarImage: null });
                  }}
                />
              </Scroll>
              <ModalFooter>
                <Button label="完成" variant="primary" onPress={props.onClose} testID="bot-avatar-done" />
              </ModalFooter>
            </>
          );
        }}
      </If>
    </Modal>
  );
}
