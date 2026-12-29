import { computed, effect, Scroll, signal, Text, token, View } from "nsh";
import { Popover } from "nsh/base";
import { Button, Icon, IconButton, Pressable, TextField } from "../../../components";
import { gitRead } from "./herdr-git-client";

type Branch = { name: string; current: boolean; remote: boolean };
export type BranchAction = "checkout" | "branch-create" | "branch-delete" | "rebase";

export function HerdrGitBranchPopover(props: {
  cwd: string;
  branch: string;
  branchRequest: number;
  busy: boolean;
  rebasing: boolean;
  choose: (action: BranchAction, name: string) => void;
}) {
  const open = signal(false);
  const search = signal("");
  const branches = signal<Branch[]>([]);
  const message = signal("");
  const name = () => search().trim();
  const filtered = computed(() => branches().filter(b => b.name.toLowerCase().includes(name().toLowerCase())));
  const create = computed(() => !props.rebasing && !!name() && !message() && !branches().some(b => b.name === name() && !b.remote));

  effect(() => {
    if (props.branchRequest) open.set(true);
  });
  effect(() => {
    if (!open()) return;
    let live = true;
    search.set("");
    branches.set([]);
    message.set("读取分支…");
    void gitRead<{ branches: Branch[] }>(props.cwd, "branches").then(result => {
      if (!live) return;
      branches.set(result.branches);
      message.set("");
    }, err => { if (live) message.set(String(err)); });
    return () => { live = false; };
  });
  const choose = (action: BranchAction, branch: string) => {
    if (props.busy) return;
    open.set(false);
    props.choose(action, branch);
  };

  return (
    <Popover open={open()} onOpenChange={event => open.set(event.open)} align="start" offset={5}
      popupClass="w-[306px] gap-1 rounded-row border border-edge bg-popover p-2 shadow-popover"
      trigger={
        <View role="button" accessibilityLabel="切换分支" testID="herdr-git-branch" tooltip={props.branch}
          class="h-8 min-w-0 flex-row cursor-pointer items-center gap-1.5 rounded-control px-1.5 hover:bg-chip">
          <Icon name="gitBranch" size={14} color={token("muted-foreground")} />
          <Text class="min-w-0 flex-1 line-clamp-1 text-caption font-semibold text-foreground" testID="herdr-changes-branch">
            {props.branch}
          </Text>
          <Icon name="chevronDown" size={12} color={token("muted-foreground")} />
        </View>
      }>
      <TextField value={search()} onChange={value => search.set(value)} placeholder="搜索或输入新分支名"
        autoFocus accessibilityLabel="搜索分支" testID="herdr-git-branch-input" />
      <If when={create()}>
        <Button label="新建并切换分支" icon="plus" size="sm" variant="ghost" disabled={props.busy}
          onPress={() => choose("branch-create", name())} testID="herdr-git-branch-create" />
      </If>
      <If when={!filtered().length}>
        <Text class="px-2 py-2 text-caption text-muted-foreground">{message() || "没有匹配的分支"}</Text>
      </If>
      <Scroll style={{ height: Math.min(filtered().length, 8) * 36 }}>
        <Each of={filtered()} key={b => (b.remote ? "remote:" : "local:") + b.name}>
          {branch => (
            <View class="h-9 flex-row items-center rounded-control hover:bg-secondary">
              <Pressable class="h-9 min-w-0 flex-1 flex-row items-center gap-2 px-2" tooltip={branch().name}
                disabled={props.busy || branch().current || props.rebasing} onPress={() => choose("checkout", branch().name)}
                accessibilityLabel={"切换到 " + branch().name} testID={"herdr-git-checkout-" + branch().name}>
                <Text class="min-w-0 flex-1 line-clamp-1 text-label text-foreground">{branch().name}</Text>
                <Text class="text-[11px] text-muted-foreground">{branch().current ? "当前" : branch().remote ? "远端" : "本地"}</Text>
              </Pressable>
              <If when={!branch().current && !props.rebasing}>
                <Pressable class="h-7 justify-center rounded-control px-2 hover:bg-chip" disabled={props.busy}
                  onPress={() => choose("rebase", branch().name)} testID={"herdr-git-rebase-" + branch().name}
                  tooltip={"将当前分支变基到 " + branch().name}>
                  <Text class="text-caption text-muted-foreground">变基</Text>
                </Pressable>
                <If when={!branch().remote}>
                  <IconButton icon="trash" variant="ghost" label={"删除分支 " + branch().name} disabled={props.busy}
                    onPress={() => choose("branch-delete", branch().name)} testID={"herdr-git-branch-delete-" + branch().name} />
                </If>
              </If>
            </View>
          )}
        </Each>
      </Scroll>
    </Popover>
  );
}
