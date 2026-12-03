import { Scroll, signal, Text, View } from "nsh";
import { Pressable } from "../../../desktop/ui/components/Pressable";
import * as m from "../client";
import { Action, bottomInset, Field, Notice, safeLeft, safeRight, safeTop } from "./shared";

export function LoginScreen() {
  const url = signal(m.hint().url), email = signal(m.hint().email), password = signal(""), invite = signal("");
  const registering = signal(false);
  const disabled = () => m.working() || !url().trim() || !email().trim() || !password() || (registering() && !invite().trim());
  const submit = () => { if (!disabled()) void m.login(url(), email(), password(), registering() ? invite() : ""); };
  return <Scroll class="flex-1 bg-background" contentClass="gap-3" keyboardShouldPersistTaps="handled"
    contentStyle={{ paddingTop: safeTop() + 48, paddingLeft: 20 + safeLeft(), paddingRight: 20 + safeRight(), paddingBottom: bottomInset() + 24 }}>
    <Text class="mb-4 text-display font-bold text-foreground">{registering() ? "注册账号" : "登录 DeepBot"}</Text>
    <Field value={url()} set={v => url.set(v)} label="协调服务地址" />
    <Field value={email()} set={v => email.set(v)} label="账号邮箱" />
    <Field value={password()} set={v => password.set(v)} label="账号口令" masked submit={submit} />
    <If when={registering()}><Field value={invite()} set={v => invite.set(v)} label="首次注册邀请码" submit={submit}/></If>
    <View class="pt-2"><Action label={m.working() ? "正在连接…" : registering() ? "注册并连接" : "登录并连接"} disabled={disabled()} press={submit} /></View>
    <Notice/><Pressable class="min-h-11 items-center justify-center" disabled={m.working()}
      onPress={() => { registering.set(!registering()); m.alert.set(""); }}>
      <Text class="text-label text-muted-foreground">{registering() ? "已有账号，去登录" : "使用邀请码注册"}</Text></Pressable>
  </Scroll>;
}
