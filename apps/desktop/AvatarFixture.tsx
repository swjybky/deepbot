/** Bloub avatar regression fixture (14 shapes, 9 expressions, 3 materials, live sidebar moods, and user avatars); never imported by production app. */
import { mount, Text, View } from "nsh";
import { BotAvatar, UserAvatar, type AvatarMood } from "./ui/components";
import { BLOUB_COLOR_PALETTE, bloubExpressions, bloubMaterials, bloubShapes } from "./ui/theme/avatar";

const SHOWCASE_MOODS: readonly { readonly mood: AvatarMood; readonly label: string }[] = [
  { mood: "awake", label: "活跃" },
  { mood: "working", label: "工作中" },
  { mood: "reviewing", label: "复核中" },
  { mood: "thinking", label: "思考中" },
  { mood: "speaking", label: "回复中" },
  { mood: "celebrate", label: "刚完成" },
  { mood: "attention", label: "新未读" },
  { mood: "approval", label: "待审批" },
  { mood: "question", label: "待回答" },
  { mood: "error", label: "出错" },
  { mood: "resting", label: "闲置" },
  { mood: "muted", label: "静音" },
  { mood: "offline", label: "离线" },
];

const USER_SEEDS = ["deepbot", "alice@example.com", "bob@example.com", "xiaobo", "chen"] as const;

function Avatars() {
  return (
    <View class="flex-1 gap-4 bg-background p-5">
      {/* Row 1: All 14 Bloub shapes across colors */}
      <View class="gap-1.5">
        <Text class="text-caption font-semibold text-muted-foreground">14 种 Bloub 轮廓</Text>
        <View class="flex-row flex-wrap gap-2.5" testID="avatar-grid">
          {bloubShapes.map((s, i) => (
            <View class="items-center gap-1">
              <BotAvatar
                shape={s.id}
                color={(BLOUB_COLOR_PALETTE[(i + 2) % BLOUB_COLOR_PALETTE.length] ?? BLOUB_COLOR_PALETTE[0]).light}
                material="flat"
                expression="natural"
                size={56}
                mood="awake"
                seed={`shape-${s.id}`}
              />
              <Text class="text-[10px] text-muted-foreground">{s.label}</Text>
            </View>
          ))}
        </View>
      </View>

      {/* Row 2: All 9 Bloub expressions */}
      <View class="gap-1.5">
        <Text class="text-caption font-semibold text-muted-foreground">9 种 Bloub 表情</Text>
        <View class="flex-row flex-wrap gap-3" testID="avatar-expressions">
          {bloubExpressions.map((expr, i) => (
            <View class="items-center gap-1">
              <BotAvatar
                shape={(bloubShapes[(i * 2) % bloubShapes.length] ?? bloubShapes[0]).id}
                color={(BLOUB_COLOR_PALETTE[(i + 5) % BLOUB_COLOR_PALETTE.length] ?? BLOUB_COLOR_PALETTE[0]).light}
                material="flat"
                expression={expr.id}
                size={56}
                mood="awake"
                seed={`expr-${expr.id}`}
              />
              <Text class="text-[10px] text-muted-foreground">{expr.label}</Text>
            </View>
          ))}
        </View>
      </View>

      {/* Row 3: Phase 1 materials (flat / sticker / matrix) + deterministic UserAvatars */}
      <View class="flex-row items-start justify-between gap-6">
        <View class="gap-1.5">
          <Text class="text-caption font-semibold text-muted-foreground">3 种材质（flat / sticker / matrix）</Text>
          <View class="flex-row flex-wrap gap-3" testID="avatar-materials">
            {bloubMaterials.map((mat, mi) =>
              (["cloud", "octopus", "spark"] as const).map((shapeId, si) => (
                <View class="items-center gap-1">
                  <BotAvatar
                    shape={shapeId}
                    color={(BLOUB_COLOR_PALETTE[(mi * 3 + si + 2) % BLOUB_COLOR_PALETTE.length] ?? BLOUB_COLOR_PALETTE[0]).light}
                    material={mat.id}
                    expression={si === 0 ? "natural" : si === 1 ? "curious" : "smile"}
                    size={56}
                    mood="awake"
                    seed={`mat-${mat.id}-${shapeId}`}
                  />
                  <Text class="text-[10px] text-muted-foreground">{`${mat.label}·${shapeId}`}</Text>
                </View>
              )),
            )}
          </View>
        </View>

        <View class="gap-1.5">
          <Text class="text-caption font-semibold text-muted-foreground">确定性 Bloub 用户头像</Text>
          <View class="flex-row flex-wrap items-center gap-2.5" testID="avatar-users">
            {USER_SEEDS.map((seed) => (
              <View class="items-center gap-1">
                <UserAvatar name={seed} seed={seed} size={42} />
                <Text class="text-[10px] text-muted-foreground">{seed.split("@", 1)[0]}</Text>
              </View>
            ))}
          </View>
        </View>
      </View>

      {/* Row 4: Sidebar multi-state expression showcase */}
      <View class="gap-1.5">
        <Text class="text-caption font-semibold text-muted-foreground">左侧栏实时状态表情映射</Text>
        <View class="flex-row flex-wrap gap-3" testID="avatar-moods">
          {SHOWCASE_MOODS.map((item, i) => (
            <View class="items-center gap-1">
              <BotAvatar
                shape={(bloubShapes[(i + 7) % bloubShapes.length] ?? bloubShapes[0]).id}
                color={(BLOUB_COLOR_PALETTE[(i + 1) % BLOUB_COLOR_PALETTE.length] ?? BLOUB_COLOR_PALETTE[0]).light}
                material={i % 4 === 2 ? "sticker" : i % 4 === 3 ? "matrix" : "flat"}
                size={48}
                mood={item.mood}
                seed={`mood-${item.mood}`}
              />
              <Text class="text-[10px] text-muted-foreground">{item.label}</Text>
            </View>
          ))}
        </View>
      </View>
    </View>
  );
}

mount(Avatars);
