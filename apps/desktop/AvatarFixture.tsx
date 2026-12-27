/** Bot avatar regression fixture (every 2D style, shape, color, mood, and size); never imported by the production app. */
import { mount, View } from "nsh";
import { BotAvatar } from "./ui/components";
import { avatarShapes, avatarStyles, botColors } from "./ui/theme/avatar";

function Avatars() {
  return (
    <View class="flex-1 gap-4 bg-background p-6">
      <View class="flex-row gap-4">
        {avatarStyles.map((st, i) => (
          <BotAvatar shape="jelly" color={(botColors[(i + 2) % botColors.length] ?? botColors[0]).hex} style={st.id} size={72} mood="awake" />
        ))}
      </View>
      <View class="flex-row gap-4">
        {avatarStyles.map((st, i) => (
          <BotAvatar shape="jelly" color={(botColors[(i + 2) % botColors.length] ?? botColors[0]).hex} style={st.id} size={72} mood="resting" />
        ))}
      </View>
      <View class="flex-row flex-wrap gap-3" testID="avatar-grid">
        {avatarShapes.map((s, i) => (
          <BotAvatar
            shape={s.id}
            color={(botColors[i % botColors.length] ?? botColors[0]).hex}
            style={(avatarStyles[i % avatarStyles.length] ?? avatarStyles[0]).id}
            size={64}
          />
        ))}
      </View>
      <View class="flex-row flex-wrap gap-3">
        {botColors.map((c, i) => (
          <BotAvatar
            shape={(avatarShapes[(i * 5) % avatarShapes.length] ?? avatarShapes[0]).id}
            color={c.hex}
            style={(avatarStyles[i % avatarStyles.length] ?? avatarStyles[0]).id}
            size={36}
          />
        ))}
      </View>
    </View>
  );
}

mount(Avatars);
