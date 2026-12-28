import { Text, token, View } from "nsh";
import { createBloubPreviewController } from "../../../desktop/ui/avatar/bloub-preview";
import { BotAvatar } from "../../../desktop/ui/components/BotAvatar";
import { Icon } from "../../../desktop/ui/components/Icon";
import { Pressable } from "../../../desktop/ui/components/Pressable";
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
} from "../../../desktop/ui/theme/avatar";

export interface MobileBloubPickerProps {
  shape: BloubShapeId;
  color: string;
  expression: BloubExpressionId;
  material: BloubPhase1MaterialId;
  onChange: (next: BloubAvatarPreset) => void;
  disabled?: boolean | undefined;
  testIdPrefix: string;
  previewSize?: number | undefined;
  hint?: string | undefined;
}

/**
 * Compact mobile Bloub avatar picker with tap-to-play preview, randomize inspiration,
 * 3 materials, 14 silhouettes, 9 expressions, and 11 official colors.
 */
export function MobileBloubPicker(props: MobileBloubPickerProps) {
  const preview = createBloubPreviewController();
  const prefix = () => props.testIdPrefix;
  const current = (): BloubAvatarPreset => ({
    shape: props.shape,
    color: props.color,
    expression: props.expression,
    material: props.material,
  });
  const update = (patch: Partial<BloubAvatarPreset>) => {
    props.onChange({ ...current(), ...patch });
  };
  const randomize = () => {
    if (props.disabled) return;
    props.onChange(randomBloubAvatar(current()));
    preview.play("hop");
  };
  const activeColor = () => props.color.trim().toLowerCase();

  return (
    <View class="gap-3.5 rounded-card border border-edge bg-card p-3.5" testID={`${prefix()}-picker`}>
      {/* Live interactive preview + randomize button */}
      <View class="flex-row items-center gap-3">
        <Pressable
          role="button"
          disabled={props.disabled}
          accessibilityLabel="点击与 Bloub 头像互动试玩"
          testID={`${prefix()}-preview`}
          onPress={() => preview.triggerTap()}
          class="items-center justify-center rounded-full bg-secondary/60 p-1.5 active:bg-chip"
        >
          <BotAvatar
            shape={props.shape}
            color={props.color}
            expression={props.expression}
            material={props.material}
            size={props.previewSize ?? 72}
            mood="awake"
            playAction={preview.playAction()}
          />
        </Pressable>
        <View class="min-w-0 flex-1 gap-2">
          <Text class="text-body font-medium text-foreground">{props.hint ?? "点击头像可互动试玩"}</Text>
          <View class="flex-row flex-wrap items-center gap-2">
            <Pressable
              role="button"
              disabled={props.disabled}
              accessibilityLabel="随机灵感"
              testID={`${prefix()}-randomize`}
              onPress={randomize}
              class="min-h-9 flex-row items-center gap-1.5 rounded-full border border-edge bg-secondary px-3 active:bg-chip"
            >
              <Icon name="skill" size={14} color={token("foreground")} />
              <Text class="text-meta font-semibold text-foreground">随机灵感</Text>
            </Pressable>
            <Pressable
              role="button"
              disabled={props.disabled}
              accessibilityLabel="眨眼试玩"
              testID={`${prefix()}-play-wink`}
              onPress={() => preview.play("wink")}
              class="min-h-9 justify-center rounded-full border border-edge bg-card px-3 active:bg-chip"
            >
              <Text class="text-meta text-muted-foreground">眨眼</Text>
            </Pressable>
          </View>
        </View>
      </View>

      {/* Materials (3) */}
      <View class="gap-1.5">
        <Text class="text-meta font-semibold text-muted-foreground">材质</Text>
        <View class="flex-row gap-2" testID={`${prefix()}-materials`}>
          {bloubMaterials.map((mat) => {
            const selected = () => props.material === mat.id;
            return (
              <Pressable
                role="radio"
                selected={selected()}
                disabled={props.disabled}
                accessibilityLabel={`材质 ${mat.label}`}
                testID={`${prefix()}-material-${mat.id}`}
                onPress={() => {
                  update({ material: mat.id });
                  preview.play("nod");
                }}
                class={`min-h-10 flex-1 flex-row items-center justify-center gap-1.5 rounded-field border px-2 ${
                  selected() ? "border-primary bg-secondary" : "border-edge bg-background"
                }`}
              >
                <BotAvatar
                  shape={props.shape}
                  color={props.color}
                  expression={props.expression}
                  material={mat.id}
                  size={22}
                  mood="awake"
                  seed={`mobile-mat-${mat.id}`}
                  static
                />
                <Text class={`text-meta ${selected() ? "font-semibold text-foreground" : "text-muted-foreground"}`}>{mat.label}</Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      {/* Silhouettes (14) */}
      <View class="gap-1.5">
        <Text class="text-meta font-semibold text-muted-foreground">轮廓</Text>
        <View class="flex-row flex-wrap gap-1.5" testID={`${prefix()}-shapes`}>
          {bloubShapes.map((s) => {
            const selected = () => props.shape === s.id;
            return (
              <Pressable
                role="radio"
                selected={selected()}
                disabled={props.disabled}
                accessibilityLabel={`轮廓 ${s.label}`}
                testID={`${prefix()}-shape-${s.id}`}
                onPress={() => update({ shape: s.id })}
                class={`h-11 w-11 items-center justify-center rounded-full border ${
                  selected() ? "border-primary bg-secondary" : "border-transparent bg-background"
                }`}
              >
                <BotAvatar
                  shape={s.id}
                  color={props.color}
                  expression={props.expression}
                  material={props.material}
                  size={32}
                  mood={selected() ? "awake" : "resting"}
                  seed={`mobile-shape-${s.id}`}
                  static
                />
              </Pressable>
            );
          })}
        </View>
      </View>

      {/* Expressions (9) */}
      <View class="gap-1.5">
        <Text class="text-meta font-semibold text-muted-foreground">表情</Text>
        <View class="flex-row flex-wrap gap-1.5" testID={`${prefix()}-expressions`}>
          {bloubExpressions.map((expr) => {
            const selected = () => props.expression === expr.id;
            return (
              <Pressable
                role="radio"
                selected={selected()}
                disabled={props.disabled}
                accessibilityLabel={`表情 ${expr.label}`}
                testID={`${prefix()}-expression-${expr.id}`}
                onPress={() => {
                  update({ expression: expr.id });
                  preview.play("glance");
                }}
                class={`min-h-9 flex-row items-center gap-1.5 rounded-full border px-2.5 ${
                  selected() ? "border-primary bg-secondary" : "border-edge bg-background"
                }`}
              >
                <BotAvatar
                  shape={props.shape}
                  color={props.color}
                  expression={expr.id}
                  material={props.material}
                  size={20}
                  mood="awake"
                  seed={`mobile-expr-${expr.id}`}
                  static
                />
                <Text class={`text-meta ${selected() ? "font-semibold text-foreground" : "text-muted-foreground"}`}>{expr.label}</Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      {/* Official Bloub 11 colors */}
      <View class="gap-1.5">
        <Text class="text-meta font-semibold text-muted-foreground">配色</Text>
        <View class="flex-row flex-wrap gap-2.5" testID={`${prefix()}-colors`}>
          {bloubColors.map((c) => {
            const selected = () => activeColor() === c.hex.toLowerCase();
            return (
              <Pressable
                role="radio"
                selected={selected()}
                disabled={props.disabled}
                accessibilityLabel={c.label}
                testID={`${prefix()}-color-${c.id}`}
                onPress={() => update({ color: c.hex })}
                class="h-8 w-8 rounded-full"
                style={[
                  { backgroundColor: c.hex },
                  selected() && { boxShadow: `0 0 0 2px ${token("card")}, 0 0 0 4px ${token("primary")}` },
                ]}
              />
            );
          })}
        </View>
      </View>
    </View>
  );
}
