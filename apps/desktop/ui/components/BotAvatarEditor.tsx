import { Picker, signal, Text, token, View, type JSX } from "nsh";
import { Input, type InputProps } from "nsh/base";
import { BOT_AVATAR_IMAGE_MAX_BYTES, CHAT_IMAGE_PIXELS } from "../../../../packages/agent/src/protocol";
import { errorMessage } from "../../../../packages/agent/src/wire-values";
import { avatarShapes, avatarStyles, botColors, resolveBloubShape, type AvatarShapeId, type AvatarStyleId } from "../theme/avatar";
import { extractHtmlDataImageFiles, sniffSupportedImageMime, type InputImageFile } from "../features/chat/pasted-images";
import { readImageSize } from "../state/chat-images";
import { notify } from "../state/feedback";
import { duringNativeModal } from "../state/ui";
import { avatarHover, BotAvatar } from "./BotAvatar";
import { Button } from "./Button";
import { Pressable } from "./Pressable";
import { SegmentedTabs } from "./SegmentedTabs";

export type BotAvatarMode = "builtin" | "image";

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

export interface BotAvatarEditorProps {
  mode: BotAvatarMode;
  onModeChange: (mode: BotAvatarMode) => void;
  shape: AvatarShapeId;
  onShapeChange: (shape: AvatarShapeId) => void;
  style: AvatarStyleId;
  onStyleChange: (style: AvatarStyleId) => void;
  color: string;
  onColorChange: (color: string) => void;
  image?: string | undefined;
  onImageSelect: (dataUri: string) => void;
  onResetBuiltin: () => void;
  /** Compact variant fits inside the Bot configuration drawer; dialog variant centers cleanly in CreateBotDialog. */
  layout?: "dialog" | "panel";
  testIdPrefix: string;
}

export function BotAvatarEditor(props: BotAvatarEditorProps): JSX.Element {
  const picking = signal(false);
  const pasteText = signal("");
  const isPanel = () => props.layout === "panel";
  const prefix = () => props.testIdPrefix;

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
    { value: "builtin" as const, label: "内置 2D", testID: `${prefix()}-avatar-mode-builtin` },
    { value: "image" as const, label: "自定义图片", testID: `${prefix()}-avatar-mode-image` },
  ];

  return (
    <View class={isPanel() ? "w-full gap-3" : "w-full items-center gap-4"} testID={`${prefix()}-avatar-editor`}>
      <View class={isPanel() ? "self-start" : "self-center"}>
        <SegmentedTabs items={modeTabs} value={props.mode} onChange={props.onModeChange} />
      </View>

      <If when={props.mode === "builtin"}>
        <If when={Boolean(props.image)}>
          <View class="w-full flex-row items-center justify-between gap-2 rounded-field border border-edge bg-secondary/70 px-3 py-2">
            <Text class="min-w-0 flex-1 text-caption text-muted-foreground">当前使用自定义图片，选任一款式或点击切回内置 2D</Text>
            <Button
              size="sm"
              variant="ghost"
              label="切回内置 2D"
              onPress={props.onResetBuiltin}
              testID={`${prefix()}-avatar-reset-from-builtin`}
            />
          </View>
        </If>

        {/* Built-in cute 2D styles (includes 3 no-eye minimalist styles + 3 cute 2D robot/dot/pixel styles) */}
        <View class={isPanel() ? "w-full gap-1.5" : "w-[336px] gap-1.5"}>
          <Text class={`text-caption text-muted-foreground ${isPanel() ? "px-0.5" : "text-center"}`}>
            内置 2D 款式（含 3 款无眼极简与 3 款 2D 萌系光点）
          </Text>
          <View
            role="radiogroup"
            accessibilityLabel="2D 头像款式"
            class={isPanel() ? "grid w-full gap-1.5" : "flex-row flex-wrap justify-center gap-1.5"}
            style={isPanel() ? { gridTemplateColumns: "1fr 1fr" } : {}}
            testID={`${prefix()}-avatar-styles`}
          >
            {avatarStyles.map((s) => {
              const hover = avatarHover();
              return (
                <View {...hover.handlers} class={isPanel() ? "min-w-0" : ""}>
                  <Pressable
                    role="radio"
                    selected={!props.image && props.style === s.id}
                    accessibilityLabel={`款式 ${s.label}`}
                    tooltip={s.description}
                    testID={`${prefix()}-avatar-style-${s.id}`}
                    onPress={() => props.onStyleChange(s.id)}
                    class={`${isPanel() ? "w-full" : "w-[106px]"} flex-row items-center gap-2 rounded-field border-[1.5px] border-transparent bg-secondary/55 px-2 py-1.5 hover:bg-secondary selected:border-ring selected:bg-card`}
                  >
                    <BotAvatar shape={props.shape} color={props.color} style={s.id} size={28} mood="awake" seed={s.id} hover={hover} />
                    <View class="min-w-0 flex-1">
                      <Text class="line-clamp-1 text-caption font-medium text-foreground">{s.label}</Text>
                      <Text class="line-clamp-1 text-[10px] text-muted-foreground">{s.group === "no-eye" ? "无眼极简" : "2D 表情"}</Text>
                    </View>
                  </Pressable>
                </View>
              );
            })}
          </View>
        </View>

        {/* Silhouettes */}
        <View
          role="radiogroup"
          accessibilityLabel="形状"
          class={`${isPanel() ? "w-full" : "w-[310px]"} flex-row flex-wrap justify-center gap-1.5`}
          testID={`${prefix()}-avatar-shapes`}
        >
          {avatarShapes.map((s) => {
            const hover = avatarHover();
            return (
              <View {...hover.handlers}>
                <Pressable
                  role="radio"
                  selected={!props.image && (props.shape === s.id || resolveBloubShape(s.id) === props.shape)}
                  accessibilityLabel={`形状 ${s.label}`}
                  testID={`${prefix()}-avatar-shape-${s.id}`}
                  onPress={() => props.onShapeChange(s.id)}
                  class={`${isPanel() ? "size-[42px]" : "size-[46px]"} items-center justify-center rounded-full border-[1.5px] border-transparent bg-card hover:bg-secondary selected:border-ring`}
                >
                  <BotAvatar
                    shape={s.id}
                    color={props.color}
                    style={props.style}
                    size={isPanel() ? 32 : 36}
                    mood={props.shape === s.id || resolveBloubShape(s.id) === props.shape ? "awake" : "resting"}
                    seed={s.id}
                    hover={hover}
                  />
                </Pressable>
              </View>
            );
          })}
        </View>
      </If>

      <If when={props.mode === "image"}>
        <View class={`${isPanel() ? "w-full" : "w-[336px]"} gap-2.5 rounded-card border border-edge bg-secondary/45 p-3`} testID={`${prefix()}-avatar-image-pane`}>
          <View class="flex-row items-center gap-3">
            <View class="shrink-0">
              <If
                when={Boolean(props.image)}
                else={
                  <View class="size-12 items-center justify-center rounded-full border border-dashed border-input bg-card">
                    <BotAvatar shape={props.shape} color={props.color} style={props.style} size={36} mood="resting" />
                  </View>
                }
              >
                <BotAvatar shape={props.shape} color={props.color} style={props.style} image={props.image} size={48} mood="awake" />
              </If>
            </View>
            <View class="min-w-0 flex-1 gap-0.5">
              <Text class="text-label font-medium text-foreground">
                {props.image ? "已设置自定义头像" : "选择本地图片作为头像"}
              </Text>
              <Text class="text-caption text-muted-foreground">
                支持 PNG、JPEG、WebP，自动压缩保存并随时可切回内置 2D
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
                label="切回内置 2D"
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

      {/* Theme color swatches (also controls chat bubble accent color in both modes) */}
      <View class={isPanel() ? "w-full gap-1.5" : "items-center gap-1.5"}>
        <If when={props.mode === "image" || isPanel()}>
          <Text class={`text-caption text-muted-foreground ${isPanel() ? "px-0.5" : "text-center"}`}>主题色</Text>
        </If>
        <View
          role="radiogroup"
          accessibilityLabel="颜色"
          class={`${isPanel() ? "w-full justify-start" : "w-[260px] justify-center"} flex-row flex-wrap`}
          style={{ rowGap: 10, columnGap: 12 }}
          testID={`${prefix()}-avatar-colors`}
        >
          {botColors.map((c) => (
            <Pressable
              role="radio"
              selected={props.color === c.hex}
              accessibilityLabel={c.label}
              testID={`${prefix()}-avatar-color-${c.id}`}
              onPress={() => props.onColorChange(c.hex)}
              class="size-[24px] rounded-full hover:opacity-90 active:opacity-80"
              style={[
                { backgroundColor: c.hex },
                props.color === c.hex && { boxShadow: `0 0 0 2px ${token("card")}, 0 0 0 3.5px ${token("ring")}` },
              ]}
            />
          ))}
        </View>
      </View>
    </View>
  );
}
