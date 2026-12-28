import { Canvas, cleanup, computed, effect, Scroll, signal, Text, token, untracked, View } from "nsh";
import type { ShareInvitePreview } from "../../../../../packages/agent/src/protocol";
import { precomputedBloubShape } from "../../avatar/bloub-profiles";
import { BLOUB_VIEW_EXTENT } from "../../avatar/bloub-renderer";
import { BotAvatar, Button, Group, Icon, IconTile, ListRow, ModalBody, ModalFooter, StatusDot, TextField, UserAvatar } from "../../components";
import { shapeOf } from "../../state/bots";
import { dismissFeedback, notify } from "../../state/feedback";
import { canSend, requestShare, runtime } from "../../state/runtime";
import { inviteClock, shareErrorMessage } from "../../state/sharing";
import { openModal, settingsSection } from "../../state/ui";

function EmptyAvatar() {
  const cloud = precomputedBloubShape("cloud");
  return <View class="size-[120px] items-center justify-center">
    <Canvas style={{ width: 120, height: 120 }} draw={(ctx, size) => {
      const scale = Math.min(size.width, size.height) / BLOUB_VIEW_EXTENT;
      const radii = cloud.radii;
      const n = radii.length;
      ctx.save();
      ctx.translate(size.width / 2, size.height / 2);
      ctx.scale(scale, scale);
      ctx.beginPath();
      for (let i = 0; i < n; i += 2) {
        const a = (i / n) * Math.PI * 2;
        const r = radii[i] ?? 1;
        const x = Math.cos(a) * r;
        const y = Math.sin(a) * r;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.closePath();
      ctx.fillStyle = token("secondary");
      ctx.fill();
      ctx.strokeStyle = token("input");
      ctx.lineWidth = 1.5 / scale;
      ctx.setLineDash([4 / scale, 3.5 / scale]);
      ctx.stroke();
      ctx.restore();
    }} />
    <View class="pointer-events-none absolute"><Icon name="link" size={26} color={token("faint-foreground")} /></View>
  </View>;
}

export function ImportBot(props: { onClose: () => void; onImported: (id: string) => void }) {
  const link = signal("");
  const preview = signal<ShareInvitePreview | undefined>(undefined);
  const redeeming = signal(false);
  const importedBotId = signal("");
  const accountId = computed(() => runtime().account?.loggedIn ? runtime().account?.accountId ?? "" : "");
  const trimmed = computed(() => link().trim());
  const clock = inviteClock(() => preview()?.expiresAt);
  const canImport = () => !!preview() && clock.seconds() > 0 && canSend() && !redeeming();
  let mounted = true;
  cleanup(() => { mounted = false; dismissFeedback("import-bot"); });
  effect(() => {
    const id = importedBotId();
    if (id && runtime().bots.some(bot => bot.id === id && bot.share?.role === "guest")) {
      untracked(() => props.onImported(id));
    }
  });
  effect(() => {
    const value = trimmed(), account = accountId();
    preview.set(undefined);
    dismissFeedback("import-bot");
    if (!value || !account) return;
    let current = true;
    const timer = setTimeout(() => {
      void requestShare({ type: "share.inspect", link: value }, "share.inspected").then(result => {
        if (current) preview.set(result.preview);
      }, error => {
        if (current) notify("error", shareErrorMessage(error), "import-bot");
      });
    }, 300);
    return () => { current = false; clearTimeout(timer); };
  });

  async function redeem() {
    if (!canImport() || (preview()?.expiresAt ?? 0) <= Date.now()) return;
    const account = accountId();
    redeeming.set(true);
    try {
      const result = await requestShare({ type: "share.redeem", link: trimmed() }, "share.redeemed");
      if (mounted && accountId() === account) importedBotId.set(result.botId);
    } catch (error) {
      if (mounted && accountId() === account) {
        preview.set(undefined);
        notify("error", shareErrorMessage(error), "import-bot");
      }
    } finally {
      if (mounted && !importedBotId()) redeeming.set(false);
    }
  }

  const identity = () => preview()?.card;
  const ownerName = () => identity()?.ownerName ?? "分享者";
  const goToLogin = () => {
    props.onClose();
    settingsSection.set("computer");
    openModal("settings");
  };
  return <>
    <Scroll class="min-h-0 flex-1">
      <ModalBody>
        <View class="items-center gap-5">
          <If when={!!identity()} else={<EmptyAvatar />}>
            <BotAvatar
              shape={shapeOf(identity()?.shape ?? "", identity()?.botId)}
              color={identity()?.color ?? token("input")}
              expression={identity()?.avatarExpression}
              material={identity()?.avatarMaterial}
              view={identity()?.avatarView}
              seed={identity()?.botId}
              size={120}
            />
            <View class="-mt-2 items-center gap-0.5" testID="import-bot-preview">
              <Text class="text-heading font-semibold text-foreground">{identity()?.name}</Text>
              <View class="flex-row items-center gap-1.5">
                <UserAvatar name={ownerName()} seed={preview()?.ownerAccountId || ownerName()} size={18} />
                <Text class="text-label text-muted-foreground">{`${ownerName()} 分享`}</Text>
                <Text class="text-label text-faint-foreground">·</Text>
                <StatusDot online={preview()?.online === true} />
                <Text class="text-label text-muted-foreground">{`${identity()?.hostLabel}${preview()?.online ? "在线" : "离线"}`}</Text>
              </View>
            </View>
          </If>
          <If when={!!accountId()} else={
            <View class="w-full items-center gap-3 rounded-card border border-dashed border-input px-3 py-10">
              <Text class="text-label text-muted-foreground">登录账号后可以导入别人分享的 Bot</Text>
              <Button label="去登录" size="sm" onPress={goToLogin} testID="import-bot-login" />
            </View>
          }>
            <TextField value={link()} onChange={value => link.set(value)} placeholder="粘贴分享链接"
              accessibilityLabel="分享链接" autoFocus readonly={redeeming()} monospace={!!link()} testID="import-bot-link"
              leading={<Icon name="link" size={16} color={token("faint-foreground")} />}
              trailing={<If when={!!preview()}><Icon name="check" size={16} color={token("online")} /></If>} />
            <View class="w-full">
              <Group>
                <ListRow leading={<IconTile icon="chat" size={32} iconSize={17} />} title="同一条对话" description="分享前的历史和之后的消息都能看到" />
                <ListRow leading={<IconTile icon="monitor" size={32} iconSize={17} />}
                  title={identity() ? `在${ownerName()}的「${identity()?.hostLabel}」上运行` : "在分享者的电脑上运行"}
                  description="你发的消息由那台电脑上的 Bot 回复" />
                <ListRow leading={<IconTile icon="shield" size={32} iconSize={17} />}
                  title={`设置由${ownerName()}管理`} description="可查看动态、资料库和配置，可确认自己发起的事项" />
              </Group>
            </View>
          </If>
        </View>
      </ModalBody>
    </Scroll>
    <ModalFooter leading={<View class="flex-row items-center gap-1.5">
      <If when={!!preview()}>
        <Icon name="clock" size={14} color={token("muted-foreground")} />
        <Text class="text-label text-muted-foreground" testID="import-bot-countdown">{clock.seconds() > 0 ? `邀请 ${clock.label()} 后失效` : "邀请已失效"}</Text>
      </If>
    </View>}>
      <Button label="取消" onPress={props.onClose} />
      <Button variant="primary" label={redeeming() ? "导入中" : "导入"} disabled={!canImport()} onPress={() => { void redeem(); }} testID="import-bot-submit" />
    </ModalFooter>
  </>;
}
