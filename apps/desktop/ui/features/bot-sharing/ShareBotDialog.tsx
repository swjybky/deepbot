import { cleanup, Clipboard, computed, Scroll, signal, Text, token, View } from "nsh";
import { AlertDialog } from "nsh/base";
import type { ShareGrant } from "../../../../../packages/agent/src/protocol";
import { BotAvatar, Button, Group, Icon, ListRow, Modal, ModalBody, ModalHeader, SectionLabel, UserAvatar } from "../../components";
import { bots } from "../../state/bots";
import { dismissFeedback, notify } from "../../state/feedback";
import { canSend, requestShare, runtime } from "../../state/runtime";
import { canShareBot, inviteClock, shareErrorMessage, sharedGuests } from "../../state/sharing";
import { closeModal, duringNativeModal, modal, sharingBotId } from "../../state/ui";

export function ShareBotDialog() {
  const open = computed(() => modal() === "shareBot");
  return <Modal open={open()} onClose={closeModal} width={440} feedbackWithinCard testID="share-bot">
    <If when={open()}><ShareBotContent /></If>
  </Modal>;
}

function ShareBotContent() {
  const bot = () => bots().find(item => item.id === sharingBotId());
  const guests = () => sharedGuests(sharingBotId());
  const invite = signal<{ link: string; expiresAt: number }>();
  const creating = signal(false);
  const revoking = signal("");
  const clock = inviteClock(() => invite()?.expiresAt);
  const hasLink = computed(() => !!invite() && clock.seconds() > 0);
  const canGenerate = () => canSend() && !!runtime().account?.loggedIn && !creating() && !!bot() && canShareBot(bot()!);
  let mounted = true;
  cleanup(() => { mounted = false; dismissFeedback("share-bot-error"); });

  async function generate() {
    if (!canGenerate()) return;
    const botId = sharingBotId();
    creating.set(true);
    dismissFeedback("share-bot-error");
    try {
      const result = await requestShare({ type: "share.create", botId }, "share.created");
      if (mounted) invite.set(result);
    } catch (error) {
      if (mounted) notify("error", shareErrorMessage(error), "share-bot-error");
    } finally {
      if (mounted) creating.set(false);
    }
  }

  async function copy() {
    const current = invite();
    if (!current || current.expiresAt <= Date.now()) return;
    try {
      await Clipboard.writeText(current.link);
      if (mounted) notify("success", "已复制分享链接", "share-bot-copy");
    } catch {
      if (mounted) notify("error", "无法复制分享链接，请重试", "share-bot-error");
    }
  }

  async function revoke(grant: ShareGrant) {
    const target = bot();
    if (!target || revoking()) return;
    revoking.set(grant.grantId);
    try {
      const result = await duringNativeModal(() => AlertDialog.show({
        title: "停止分享",
        description: `停止后，${grant.guestName} 对「${target.name}」的访问权限将被撤销`,
        actions: [{ id: "cancel", label: "取消", role: "cancel" }, { id: "revoke", label: "停止分享", role: "destructive" }],
      }));
      if (result.action !== "revoke" || !mounted) return;
      await requestShare({ type: "share.revoke", grantId: grant.grantId }, "share.revoked");
    } catch (error) {
      if (mounted) notify("error", shareErrorMessage(error), "share-bot-error");
    } finally {
      if (mounted) revoking.set("");
    }
  }

  return <>
    <ModalHeader title={`分享「${bot()?.name ?? "Bot"}」`} onClose={closeModal} />
    <Scroll class="max-h-[570px]">
      <ModalBody>
        <View class="flex-row items-center gap-3.5">
          <View class="shrink-0">
            <BotAvatar
              shape={bot()?.shape ?? "cloud"}
              color={bot()?.color ?? token("input")}
              style={bot()?.avatarStyle}
              expression={bot()?.avatarExpression}
              material={bot()?.avatarMaterial}
              view={bot()?.avatarView}
              image={bot()?.avatarImage}
              seed={bot()?.id}
              size={56}
            />
          </View>
          <View class="min-w-0 flex-1">
            <Text class="text-body font-semibold text-foreground">{bot()?.name}</Text>
            <Text class="text-caption text-muted-foreground">对方可查看聊天历史、动态、资料库和配置，可发消息并确认自己发起的事项。Bot 在这台电脑上按你的权限运行</Text>
          </View>
        </View>
        <View class="gap-2">
          <SectionLabel title="邀请链接" first />
          <View class="gap-2.5 rounded-card border border-border px-3.5 py-3">
            <If when={hasLink()} else={
              <View class="flex-row items-center justify-between gap-2">
                <Text class="min-w-0 flex-1 text-caption text-muted-foreground">{!runtime().account?.loggedIn ? "登录账号后可以分享 Bot" : invite() ? "邀请已失效" : "邀请 5 分钟内有效"}</Text>
                <Button size="sm" label={creating() ? "生成中" : "生成链接"} disabled={!canGenerate()} onPress={() => { void generate(); }} testID="share-bot-generate" />
              </View>
            }>
              <View class="flex-row items-center gap-2">
                <View class="h-10 min-w-0 flex-1 flex-row items-center gap-2 rounded-field border border-edge bg-secondary px-3">
                  <Icon name="link" size={16} color={token("icon-foreground")} />
                  <Text class="min-w-0 flex-1 line-clamp-1 font-mono text-label text-foreground" testID="share-bot-link">{invite()?.link}</Text>
                </View>
                <Button size="sm" icon="copy" label="复制" onPress={() => { void copy(); }} testID="share-bot-copy" />
              </View>
              <View class="flex-row items-center justify-between gap-2">
                <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
                  <Icon name="clock" size={14} color={token("muted-foreground")} />
                  <Text class="text-caption text-muted-foreground" testID="share-bot-countdown">{`${clock.label()} 后失效 · 只能被一个账号导入`}</Text>
                </View>
              </View>
            </If>
          </View>
        </View>
        <View class="gap-2">
          <SectionLabel title="已分享给" first />
          <Group density="compact">
            <If when={guests().length === 0}><ListRow title="暂无" /></If>
            <Each of={guests()} key={guest => guest.grantId}>{guest => <ListRow
              title={guest().guestName}
              description={`${new Date(guest().createdAt).getMonth() + 1} 月 ${new Date(guest().createdAt).getDate()} 日加入`}
              leading={<UserAvatar name={guest().guestName} size={32} />}
              trailing={<Button size="sm" label="停止分享" accessibilityLabel={`停止向 ${guest().guestName} 分享`}
                disabled={!!revoking()} testID="share-bot-revoke" onPress={() => { void revoke(guest()); }} />}
              testID={`share-guest-${guest().grantId}`}
            />}</Each>
          </Group>
        </View>
      </ModalBody>
    </Scroll>
  </>;
}
