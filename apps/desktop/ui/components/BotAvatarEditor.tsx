import { Picker, signal, Text, token, View, type JSX } from "nsh";
import { Input, type InputProps } from "nsh/base";
import { BOT_AVATAR_IMAGE_MAX_BYTES, CHAT_IMAGE_PIXELS } from "../../../../packages/agent/src/protocol";
import { errorMessage } from "../../../../packages/agent/src/wire-values";
import type { ActionId, StateId } from "../avatar/bloub-core";
import { createBloubPreviewController, type BloubPreviewController } from "../avatar/bloub-preview";
import {
  bloubColors,
  bloubExpressions,
  bloubMaterials,
  bloubShapes,
  randomBloubAvatar,
  type BloubAvatarPreset,
  type BloubExpressionId,
  type BloubPhase1MaterialId,
  type BloubShapeId,
} from "../theme/avatar";
import { extractHtmlDataImageFiles, sniffSupportedImageMime, type InputImageFile } from "../features/chat/pasted-images";
import { readImageSize } from "../state/chat-images";
import { notify } from "../state/feedback";
import { duringNativeModal } from "../state/ui";
import { avatarHover, BotAvatar } from "./BotAvatar";
import { Button } from "./Button";
import { Icon } from "./Icon";
import { Pressable } from "./Pressable";
import { SegmentedTabs } from "./SegmentedTabs";

export { createBloubPreviewController, type BloubPreviewController };
export type BotAvatarMode = "builtin" | "image";

const PREVIEW_ACTIONS: readonly { readonly id: ActionId; readonly label: string }[] = [
  { id: "hop", label: "跃起" },
  { id: "wink", label: "眨眼" },
  { id: "laugh", label: "大笑" },
];

const PREVIEW_STATES: readonly { readonly id: StateId; readonly label: string }[] = [
  { id: "work", label: "工作" },
  { id: "think", label: "思考" },
];

/** Reads, sniffs, and validates a local image file into a compact data URI ready for preview and `bot.upsert`. */
export async function loadBotAvatarImageFile(file: InputImageFile): Promise<string> {
  if (file.size > BOT_AVATAR_IMAGE_MAX_BYTES) {
    throw new Error("头像图片不能超过 6 MiB，请缩小后重试");
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (!bytes.byteLength || bytes.byteLength > BOT_AVATAR_IMAGE_MAX_BYTES) {
    throw new Error("头像图片不能超过 6 MiB，请缩小后重试");
  }
  const mimeType = sniffSupportedImageMime(bytes);
  if (!mimeType) {
    throw new Error("头像仅支持 PNG、JPEG 或 WebP 图片");
  }
  let data: string;
  if (typeof Buffer !== "undefined") {
    data = Buffer.from(bytes).toString("base64");
  } else {
    const chunks: string[] = [];
    for (let offset = 0; offset < bytes.length; offset += 8192) {
      chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + 8192)));
    }
    data = btoa(chunks.join(""));
  }
  const src = `data:${mimeType};base64,${data}`;
  const size = await readImageSize(src).catch(() => {
    throw new Error("无法读取该图片，请重新选择其他图片");
  });
  if (!size.width || !size.height || size.width * size.height > CHAT_IMAGE_PIXELS) {
    throw new Error("头像图片像素过多，请裁剪或缩小后重试");
  }
  return src;
}

export interface BloubPreviewStageProps {
  shape: BloubShapeId;
  color: string;
  expression: BloubExpressionId;
  material: BloubPhase1MaterialId;
  image?: string | undefined;
  size: number;
  controller: BloubPreviewController;
  onRandomize?: () => void;
  layout?: "dialog" | "panel";
  testIdPrefix: string;
}

/** Interactive live Bloub preview stage: hover eye-tracking, tap-to-bounce gesture, state previews, and randomize trigger. */
export function BloubPreviewStage(props: BloubPreviewStageProps): JSX.Element {
  const stageHover = avatarHover();
  const isPanel = () => props.layout === "panel";
  const prefix = () => props.testIdPrefix;
  const hasImage = () => Boolean(props.image && props.image.trim().length > 0);

  return (
    <View
      {...stageHover.handlers}
      class={
        isPanel()
          ? "w-full gap-2.5 rounded-field border border-edge bg-secondary/45 p-2.5"
          : "w-full items-center gap-2.5"
      }
      testID={`${prefix()}-avatar-stage`}
    >
      <View class={isPanel() ? "flex-row items-center gap-3" : "items-center gap-2"}>
        <Pressable
          role="button"
          accessibilityLabel={hasImage() ? "当前自定义头像预览" : "点击与 Bloub 互动试玩"}
          tooltip={hasImage() ? "当前为自定义本地图片" : "点一点试试动态互动，移动鼠标跟随视线"}
          testID={`${prefix()}-avatar-preview`}
          onPress={() => {
            if (!hasImage()) props.controller.triggerTap();
          }}
          class="items-center justify-center rounded-full p-1 hover:bg-secondary/70 active:scale-[0.97]"
        >
          <BotAvatar
            shape={props.shape}
            color={props.color}
            expression={props.expression}
            material={props.material}
            image={props.image}
            size={props.size}
            mood="awake"
            previewState={hasImage() ? undefined : props.controller.previewState()}
            playAction={hasImage() ? undefined : props.controller.playAction()}
            hover={stageHover}
          />
        </Pressable>

        <If when={isPanel()}>
          <View class="min-w-0 flex-1 gap-1.5">
            <View class="flex-row items-center justify-between gap-2">
              <Text class="text-caption font-medium text-foreground">
                {hasImage() ? "自定义头像" : "动态试玩预览"}
              </Text>
              <If when={Boolean(props.onRandomize) && !hasImage()}>
                <Pressable
                  role="button"
                  accessibilityLabel="随机灵感"
                  tooltip="一键随机搭配轮廓、配色、表情与材质"
                  testID={`${prefix()}-avatar-randomize`}
                  onPress={() => props.onRandomize?.()}
                  class="flex-row items-center gap-1 rounded-full border border-edge bg-card px-2.5 py-1 hover:bg-secondary active:bg-chip"
                >
                  <Icon name="skill" size={12} color={token("foreground")} />
                  <Text class="text-[11px] font-medium text-foreground">随机灵感</Text>
                </Pressable>
              </If>
            </View>
            <If when={!hasImage()} else={<Text class="text-[11px] text-muted-foreground">切回「Bloub 形象」即可体验互动与随机搭配</Text>}>
              <View class="flex-row flex-wrap items-center gap-1">
                {PREVIEW_ACTIONS.map((act) => (
                  <Pressable
                    role="button"
                    accessibilityLabel={`试玩动作 ${act.label}`}
                    testID={`${prefix()}-avatar-play-${act.id}`}
                    onPress={() => props.controller.play(act.id)}
                    class="rounded-full border border-edge bg-card px-2 py-0.5 hover:bg-secondary active:bg-chip"
                  >
                    <Text class="text-[11px] text-muted-foreground">{act.label}</Text>
                  </Pressable>
                ))}
                {PREVIEW_STATES.map((st) => (
                  <Pressable
                    role="button"
                    selected={props.controller.previewState() === st.id}
                    accessibilityLabel={`预览状态 ${st.label}`}
                    testID={`${prefix()}-avatar-state-${st.id}`}
                    onPress={() => props.controller.toggleState(st.id)}
                    class="rounded-full border border-edge bg-card px-2 py-0.5 hover:bg-secondary selected:border-ring selected:bg-card"
                  >
                    <Text class={`text-[11px] ${props.controller.previewState() === st.id ? "font-medium text-foreground" : "text-muted-foreground"}`}>
                      {st.label}
                    </Text>
                  </Pressable>
                ))}
              </View>
            </If>
          </View>
        </If>
      </View>

      <If when={!isPanel() && !hasImage()}>
        <View class="flex-row flex-wrap items-center justify-center gap-1.5">
          <If when={Boolean(props.onRandomize)}>
            <Pressable
              role="button"
              accessibilityLabel="随机灵感"
              tooltip="一键随机搭配轮廓、配色、表情与材质"
              testID={`${prefix()}-avatar-randomize`}
              onPress={() => props.onRandomize?.()}
              class="flex-row items-center gap-1 rounded-full border border-edge bg-card px-2.5 py-1 hover:bg-secondary active:bg-chip"
            >
              <Icon name="skill" size={13} color={token("foreground")} />
              <Text class="text-caption font-medium text-foreground">随机灵感</Text>
            </Pressable>
          </If>
          {PREVIEW_ACTIONS.map((act) => (
            <Pressable
              role="button"
              accessibilityLabel={`试玩动作 ${act.label}`}
              testID={`${prefix()}-avatar-play-${act.id}`}
              onPress={() => props.controller.play(act.id)}
              class="rounded-full border border-edge bg-secondary/60 px-2.5 py-1 hover:bg-secondary active:bg-chip"
            >
              <Text class="text-caption text-muted-foreground">{act.label}</Text>
            </Pressable>
          ))}
          {PREVIEW_STATES.map((st) => (
            <Pressable
              role="button"
              selected={props.controller.previewState() === st.id}
              accessibilityLabel={`预览状态 ${st.label}`}
              testID={`${prefix()}-avatar-state-${st.id}`}
              onPress={() => props.controller.toggleState(st.id)}
              class="rounded-full border border-edge bg-secondary/60 px-2.5 py-1 hover:bg-secondary selected:border-ring selected:bg-card"
            >
              <Text class={`text-caption ${props.controller.previewState() === st.id ? "font-medium text-foreground" : "text-muted-foreground"}`}>
                {st.label}
              </Text>
            </Pressable>
          ))}
        </View>
      </If>
    </View>
  );
}

export interface BotAvatarEditorProps {
  mode: BotAvatarMode;
  onModeChange: (mode: BotAvatarMode) => void;
  shape: BloubShapeId;
  onShapeChange: (shape: BloubShapeId) => void;
  expression: BloubExpressionId;
  onExpressionChange: (expression: BloubExpressionId) => void;
  material: BloubPhase1MaterialId;
  onMaterialChange: (material: BloubPhase1MaterialId) => void;
  color: string;
  onColorChange: (color: string) => void;
  onRandomize?: (next: BloubAvatarPreset) => void;
  image?: string | undefined;
  onImageSelect: (dataUri: string) => void;
  onResetBuiltin: () => void;
  /** Optional shared interactive preview controller (used by CreateBotDialog's hero stage). */
  preview?: BloubPreviewController | undefined;
  /** Compact variant fits inside the Bot configuration drawer; dialog variant centers cleanly in CreateBotDialog. */
  layout?: "dialog" | "panel";
  testIdPrefix: string;
}

export function BotAvatarEditor(props: BotAvatarEditorProps): JSX.Element {
  const picking = signal(false);
  const pasteText = signal("");
  const localPreview = createBloubPreviewController();
  const preview = () => props.preview ?? localPreview;
  const isPanel = () => props.layout === "panel";
  const prefix = () => props.testIdPrefix;
  const activeColor = () => props.color.trim().toLowerCase();

  function triggerRandomize() {
    const next = randomBloubAvatar({
      shape: props.shape,
      color: props.color,
      expression: props.expression,
      material: props.material,
    });
    if (props.onRandomize) {
      props.onRandomize(next);
    } else {
      props.onShapeChange(next.shape);
      props.onColorChange(next.color);
      props.onExpressionChange(next.expression);
      props.onMaterialChange(next.material);
    }
    preview().play("hop");
  }

  async function applyImageFile(file: InputImageFile) {
    picking.set(true);
    try {
      const src = await loadBotAvatarImageFile(file);
      props.onImageSelect(src);
    } catch (error) {
      notify("error", errorMessage(error, "无法导入头像图片"));
    } finally {
      picking.set(false);
    }
  }

  async function pickLocalImage() {
    if (picking()) return;
    picking.set(true);
    try {
      const selected = await duringNativeModal(() =>
        Picker.pickImages({ multiple: false, maxDimension: 512, quality: 0.9, format: "compatible" }),
      );
      const first = selected[0]?.file;
      if (!first) return;
      const src = await loadBotAvatarImageFile(first);
      props.onImageSelect(src);
    } catch (error) {
      notify("error", errorMessage(error, "无法选择本地图片"));
    } finally {
      picking.set(false);
    }
  }

  const handlePaste: NonNullable<InputProps["onPaste"]> = (event) => {
    const pastedFiles = event.files.length ? event.files : extractHtmlDataImageFiles(event.html, 1);
    const first = pastedFiles[0];
    if (!first) return;
    pasteText.set("");
    void applyImageFile(first);
  };

  const modeTabs = [
    { value: "builtin" as const, label: "Bloub 形象", testID: `${prefix()}-avatar-mode-builtin` },
    { value: "image" as const, label: "自定义图片", testID: `${prefix()}-avatar-mode-image` },
  ];

  const containerWidth = () => (isPanel() ? "w-full" : "w-[352px]");

  return (
    <View class={isPanel() ? "w-full gap-2.5" : "w-full items-center gap-2.5"} testID={`${prefix()}-avatar-editor`}>
      <View class={isPanel() ? "w-full flex-row items-center justify-between gap-2" : "self-center"}>
        <SegmentedTabs items={modeTabs} value={props.mode} onChange={props.onModeChange} />
      </View>

      <If when={isPanel() && props.mode === "builtin"}>
        <BloubPreviewStage
          layout="panel"
          testIdPrefix={prefix()}
          shape={props.shape}
          color={props.color}
          expression={props.expression}
          material={props.material}
          image={props.image}
          size={60}
          controller={preview()}
          onRandomize={triggerRandomize}
        />
      </If>

      <If when={props.mode === "builtin"}>
        <If when={Boolean(props.image)}>
          <View class={`${containerWidth()} flex-row items-center justify-between gap-2 rounded-field border border-edge bg-secondary/70 px-3 py-2`}>
            <Text class="min-w-0 flex-1 text-caption text-muted-foreground">当前使用自定义图片，选择任一 Bloub 参数或点击切回内置形象</Text>
            <Button
              size="sm"
              variant="ghost"
              label="切回 Bloub"
              onPress={props.onResetBuiltin}
              testID={`${prefix()}-avatar-reset-from-builtin`}
            />
          </View>
        </If>

        {/* Material selector: flat / sticker / matrix */}
        <View class={`${containerWidth()} gap-1.5`}>
          <Text class={`text-caption text-muted-foreground ${isPanel() ? "px-0.5" : "text-center"}`}>材质</Text>
          <View
            role="radiogroup"
            accessibilityLabel="Bloub 材质"
            class="grid w-full gap-1.5"
            style={{ gridTemplateColumns: "1fr 1fr 1fr" }}
            testID={`${prefix()}-avatar-materials`}
          >
            {bloubMaterials.map((mat) => {
              const selected = () => !props.image && props.material === mat.id;
              return (
                <View class="min-w-0">
                  <Pressable
                    role="radio"
                    selected={selected()}
                    accessibilityLabel={`材质 ${mat.label}`}
                    tooltip={mat.subtitle}
                    testID={`${prefix()}-avatar-material-${mat.id}`}
                    onPress={() => {
                      props.onMaterialChange(mat.id);
                      preview().play("nod");
                    }}
                    class="w-full flex-row items-center gap-2 rounded-field border-[1.5px] border-transparent bg-secondary/55 px-2 py-1.5 hover:bg-secondary selected:border-ring selected:bg-card"
                  >
                    <BotAvatar
                      shape={props.shape}
                      color={props.color}
                      expression={props.expression}
                      material={mat.id}
                      size={26}
                      mood="awake"
                      seed={mat.id}
                      static
                    />
                    <View class="min-w-0 flex-1">
                      <Text class="line-clamp-1 text-caption font-medium text-foreground">{mat.label}</Text>
                      <Text class="line-clamp-1 text-[10px] text-muted-foreground">{mat.subtitle}</Text>
                    </View>
                  </Pressable>
                </View>
              );
            })}
          </View>
        </View>

        {/* 14 Bloub silhouettes */}
        <View class={`${containerWidth()} gap-1.5`}>
          <Text class={`text-caption text-muted-foreground ${isPanel() ? "px-0.5" : "text-center"}`}>轮廓（14 种）</Text>
          <View
            role="radiogroup"
            accessibilityLabel="Bloub 轮廓"
            class="w-full flex-row flex-wrap justify-center gap-1.5"
            testID={`${prefix()}-avatar-shapes`}
          >
            {bloubShapes.map((s) => {
              const selected = () => !props.image && props.shape === s.id;
              return (
                <Pressable
                  role="radio"
                  selected={selected()}
                  accessibilityLabel={`轮廓 ${s.label}`}
                  tooltip={s.label}
                  testID={`${prefix()}-avatar-shape-${s.id}`}
                  onPress={() => props.onShapeChange(s.id)}
                  class={`${isPanel() ? "size-[38px]" : "size-[42px]"} items-center justify-center rounded-full border-[1.5px] border-transparent bg-card hover:bg-secondary selected:border-ring`}
                >
                  <BotAvatar
                    shape={s.id}
                    color={props.color}
                    expression={props.expression}
                    material={props.material}
                    size={isPanel() ? 28 : 32}
                    mood={selected() ? "awake" : "resting"}
                    seed={s.id}
                    static
                  />
                </Pressable>
              );
            })}
          </View>
        </View>

        {/* 9 Bloub expressions */}
        <View class={`${containerWidth()} gap-1.5`}>
          <Text class={`text-caption text-muted-foreground ${isPanel() ? "px-0.5" : "text-center"}`}>表情（9 种）</Text>
          <View
            role="radiogroup"
            accessibilityLabel="Bloub 表情"
            class="grid w-full gap-1.5"
            style={{ gridTemplateColumns: "1fr 1fr 1fr" }}
            testID={`${prefix()}-avatar-expressions`}
          >
            {bloubExpressions.map((expr) => {
              const selected = () => !props.image && props.expression === expr.id;
              return (
                <Pressable
                  role="radio"
                  selected={selected()}
                  accessibilityLabel={`表情 ${expr.label}`}
                  testID={`${prefix()}-avatar-expression-${expr.id}`}
                  onPress={() => {
                    props.onExpressionChange(expr.id);
                    preview().play("glance");
                  }}
                  class="w-full flex-row items-center gap-1.5 rounded-field border-[1.5px] border-transparent bg-secondary/55 px-2 py-1 hover:bg-secondary selected:border-ring selected:bg-card"
                >
                  <BotAvatar
                    shape={props.shape}
                    color={props.color}
                    expression={expr.id}
                    material={props.material}
                    size={22}
                    mood="awake"
                    seed={`expr-${expr.id}`}
                    static
                  />
                  <Text class="min-w-0 flex-1 line-clamp-1 text-caption font-medium text-foreground">{expr.label}</Text>
                </Pressable>
              );
            })}
          </View>
        </View>
      </If>

      <If when={props.mode === "image"}>
        <View class={`${containerWidth()} gap-2.5 rounded-card border border-edge bg-secondary/45 p-3`} testID={`${prefix()}-avatar-image-pane`}>
          <View class="flex-row items-center gap-3">
            <View class="shrink-0">
              <If
                when={Boolean(props.image)}
                else={
                  <View class="size-12 items-center justify-center rounded-full border border-dashed border-input bg-card">
                    <BotAvatar
                      shape={props.shape}
                      color={props.color}
                      expression={props.expression}
                      material={props.material}
                      size={36}
                      mood="resting"
                    />
                  </View>
                }
              >
                <BotAvatar
                  shape={props.shape}
                  color={props.color}
                  expression={props.expression}
                  material={props.material}
                  image={props.image}
                  size={48}
                  mood="awake"
                />
              </If>
            </View>
            <View class="min-w-0 flex-1 gap-0.5">
              <Text class="text-label font-medium text-foreground">
                {props.image ? "已设置自定义头像" : "选择本地图片作为头像"}
              </Text>
              <Text class="text-caption text-muted-foreground">
                支持 PNG、JPEG、WebP，自动压缩保存并随时可切回内置 Bloub 形象
              </Text>
            </View>
          </View>
          <View class="flex-row flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="primary"
              label={picking() ? "处理中…" : props.image ? "更换图片" : "选择本地图片"}
              disabled={picking()}
              onPress={() => { void pickLocalImage(); }}
              testID={`${prefix()}-avatar-pick-image`}
            />
            <If when={Boolean(props.image)}>
              <Button
                size="sm"
                variant="secondary"
                label="切回 Bloub 形象"
                disabled={picking()}
                onPress={props.onResetBuiltin}
                testID={`${prefix()}-avatar-reset-builtin`}
              />
            </If>
          </View>
          <Input
            value={pasteText()}
            onChange={({ value }) => pasteText.set(value)}
            onPaste={handlePaste}
            placeholder="也可点此按 Ctrl+V 直接粘贴图片"
            accessibilityLabel="粘贴 Bot 头像图片"
            testID={`${prefix()}-avatar-paste-input`}
            class="h-9 w-full rounded-field border border-input bg-card px-2.5 text-caption text-foreground placeholder:text-faint-foreground focus:border-ring"
          />
        </View>
      </If>

      {/* Official Bloub 11-color palette (also controls chat bubble accent color in both modes) */}
      <View class={isPanel() ? "w-full gap-1.5" : "items-center gap-1.5"}>
        <Text class={`text-caption text-muted-foreground ${isPanel() ? "px-0.5" : "text-center"}`}>
          {props.mode === "image" ? "主题色" : "配色（11 种）"}
        </Text>
        <View
          role="radiogroup"
          accessibilityLabel="颜色"
          class={`${isPanel() ? "w-full justify-start" : "w-[290px] justify-center"} flex-row flex-wrap`}
          style={{ rowGap: 10, columnGap: 12 }}
          testID={`${prefix()}-avatar-colors`}
        >
          {bloubColors.map((c) => {
            const isSelected = () => activeColor() === c.hex.toLowerCase();
            return (
              <Pressable
                role="radio"
                selected={isSelected()}
                accessibilityLabel={c.label}
                tooltip={c.label}
                testID={`${prefix()}-avatar-color-${c.id}`}
                onPress={() => props.onColorChange(c.hex)}
                class="size-[24px] rounded-full hover:opacity-90 active:opacity-80"
                style={[
                  { backgroundColor: c.hex },
                  isSelected() && { boxShadow: `0 0 0 2px ${token("card")}, 0 0 0 3.5px ${token("ring")}` },
                ]}
              />
            );
          })}
        </View>
      </View>
    </View>
  );
}
