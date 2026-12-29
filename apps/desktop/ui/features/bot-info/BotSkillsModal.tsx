import { computed, effect, Scroll, signal, Text, token, untracked, View, windowSize } from "nsh";
import { Input } from "nsh/base";
import { Button, Icon, IconButton, ListRow, Modal, ModalFooter, ModalHeader, Pressable, Switch } from "../../components";
import { command, runtime, type RuntimeBot } from "../../state/runtime";
import { openModal, settingsSection } from "../../state/ui";
import { filterAndGroupBotSkills, summarizeBotSkills, type BotSkillRowItem } from "./config-model";

const tabular = { fontVariant: "tabular-nums" } as const;

function BotSkillRow(props: {
  item: BotSkillRowItem;
  separated: boolean;
  onToggle: (skillId: string, enabled: boolean) => void;
}) {
  const staleId = () => (props.item.kind === "stale" ? props.item.id : "");
  const skill = () => (props.item.kind === "stale" ? undefined : props.item.skill);
  const isUnhealthy = () => props.item.kind === "unhealthy";
  const isEnabled = () => props.item.kind !== "stale" && props.item.enabled;

  return (
    <View class={props.separated ? "border-t border-divider" : ""}>
      <If
        when={props.item.kind === "stale"}
        else={
          <If when={skill()}>
            {(entry) => (
              <If
                when={isUnhealthy()}
                else={
                  <ListRow
                    title={entry().name}
                    description={entry().description}
                    singleLineDescription
                    trailing={
                      <Switch
                        label={`启用技能 ${entry().name}`}
                        checked={isEnabled()}
                        onChange={(next) => props.onToggle(entry().id, next)}
                        testID={`bot-skill-switch-${entry().id}`}
                      />
                    }
                  />
                }
              >
                <ListRow
                  title={entry().name}
                  description={entry().reason ?? "技能目录异常"}
                  singleLineDescription
                  trailing={
                    <If
                      when={isEnabled()}
                      else={
                        <Switch
                          label={`启用技能 ${entry().name}`}
                          checked={false}
                          disabled
                          onChange={() => {}}
                          testID={`bot-skill-switch-${entry().id}`}
                        />
                      }
                    >
                      <IconButton
                        icon="trash"
                        variant="ghost"
                        label={`移除异常技能 ${entry().name}`}
                        onPress={() => props.onToggle(entry().id, false)}
                        testID={`bot-skill-remove-stale-${entry().id}`}
                      />
                    </If>
                  }
                />
              </If>
            )}
          </If>
        }
      >
        <ListRow
          testID={`bot-skill-stale-${staleId()}`}
          title={`已移除的技能：${staleId()}`}
          description="共享目录中已找不到该技能，不会加载到对话"
          trailing={
            <IconButton
              icon="trash"
              variant="ghost"
              label={`移除失效技能 ${staleId()}`}
              onPress={() => props.onToggle(staleId(), false)}
              testID={`bot-skill-remove-stale-${staleId()}`}
            />
          }
        />
      </If>
    </View>
  );
}

export function BotSkillsModal(props: {
  open: boolean;
  bot: RuntimeBot | undefined;
  onClose: () => void;
}) {
  const query = signal("");

  effect(() => {
    if (!props.open) untracked(() => query.set(""));
  });

  const skills = computed(() => runtime().skills ?? []);
  const summary = computed(() => summarizeBotSkills(skills(), props.bot?.skillIds));
  const grouped = computed(() => filterAndGroupBotSkills(skills(), props.bot?.skillIds, query()));

  const setSkill = (skillId: string, enabled: boolean) => {
    const bot = props.bot;
    if (!bot) return;
    command({ type: "bot.skill.set", botId: bot.id, skillId, enabled });
  };

  const openSkillLibrary = () => {
    settingsSection.set("skills");
    openModal("settings");
  };

  return (
    <Modal
      open={props.open && !!props.bot}
      onClose={props.onClose}
      width={Math.min(560, windowSize().width - 32)}
      height={Math.min(540, windowSize().height - 32)}
      feedbackWithinCard
      testID="bot-skills-modal"
    >
      <ModalHeader title={`${props.bot?.name ?? ""} · 技能配置`} onClose={props.onClose} />
      <View class="gap-2 border-b border-divider px-6 py-3">
        <View class="h-9 flex-row items-center gap-2 rounded-field border border-border-subtle bg-surface-subtle/60 px-2.5 focus-within:border-ring">
          <Icon name="search" size={14} color={token("faint-foreground")} />
          <Input
            value={query()}
            onChange={({ value }) => query.set(value)}
            placeholder="搜索技能名称或用途…"
            accessibilityLabel="搜索共享技能"
            testID="bot-skills-search"
            class="h-full min-w-0 flex-1 text-label text-foreground placeholder:text-faint-foreground"
          />
          <If when={!!query()}>
            <Pressable
              onPress={() => query.set("")}
              accessibilityLabel="清空搜索"
              testID="bot-skills-search-clear"
              class="size-5 shrink-0 items-center justify-center rounded-full hover:bg-chip active:bg-nav-active"
            >
              <Icon name="close" size={12} color={token("muted-foreground")} />
            </Pressable>
          </If>
        </View>
        <View class="flex-row items-center justify-between gap-2 px-0.5">
          <Text style={tabular} class="text-caption text-muted-foreground">
            {`已启用 ${summary().enabledCount} / ${summary().totalCount} 个共享技能`}
          </Text>
          <If when={summary().issueCount > 0}>
            <Text style={tabular} class="text-caption font-medium text-feedback-warning">
              {`${summary().issueCount} 项异常需处理`}
            </Text>
          </If>
        </View>
      </View>
      <Scroll class="min-h-0 flex-1 bg-panel" contentClass="gap-3.5 px-6 py-4" testID="bot-skills-modal-list">
        <If
          when={!summary().emptyCatalog}
          else={
            <View
              class="rounded-row border border-dashed border-input bg-card px-4 py-6"
              testID="bot-skills-empty"
            >
              <Text class="text-center text-body font-medium text-foreground">暂无共享技能</Text>
              <Text class="mt-1 text-center text-caption text-muted-foreground">
                在「设置 → 技能」中导入后，可在此为当前 Bot 单独启停
              </Text>
            </View>
          }
        >
          <If
            when={grouped().totalMatches > 0}
            else={
              <View
                class="items-center gap-2 rounded-row border border-dashed border-input bg-card px-4 py-6"
                testID="bot-skills-search-empty"
              >
                <Text class="text-center text-caption text-muted-foreground">没有匹配的共享技能</Text>
                <Button size="sm" variant="ghost" label="清空搜索" onPress={() => query.set("")} />
              </View>
            }
          >
            <If when={grouped().issues.length > 0}>
              <View class="gap-1.5" testID="bot-skills-group-issues">
                <View class="flex-row items-center gap-1.5 px-0.5">
                  <Text class="text-caption font-semibold text-feedback-warning">异常与失效</Text>
                  <Text style={tabular} class="text-[11px] text-feedback-warning">
                    {String(grouped().issues.length)}
                  </Text>
                </View>
                <View class="rounded-row border border-feedback-warning-border bg-card">
                  <Each of={grouped().issues} key={(item) => item.kind === "stale" ? `stale:${item.id}` : `bad:${item.skill.id}`}>
                    {(item, index) => <BotSkillRow item={item()} separated={index() > 0} onToggle={setSkill} />}
                  </Each>
                </View>
              </View>
            </If>

            <If when={grouped().enabled.length > 0}>
              <View class="gap-1.5" testID="bot-skills-group-enabled">
                <View class="flex-row items-center gap-1.5 px-0.5">
                  <Text class="text-caption font-semibold text-faint-foreground">已启用</Text>
                  <Text style={tabular} class="text-[11px] text-faint-foreground">
                    {String(grouped().enabled.length)}
                  </Text>
                </View>
                <View class="rounded-row border border-border-subtle bg-card">
                  <Each of={grouped().enabled} key={(item) => item.kind === "ready" ? item.skill.id : ""}>
                    {(item, index) => <BotSkillRow item={item()} separated={index() > 0} onToggle={setSkill} />}
                  </Each>
                </View>
              </View>
            </If>

            <If when={grouped().available.length > 0}>
              <View class="gap-1.5" testID="bot-skills-group-available">
                <View class="flex-row items-center gap-1.5 px-0.5">
                  <Text class="text-caption font-semibold text-faint-foreground">未启用</Text>
                  <Text style={tabular} class="text-[11px] text-faint-foreground">
                    {String(grouped().available.length)}
                  </Text>
                </View>
                <View class="rounded-row border border-border-subtle bg-card">
                  <Each of={grouped().available} key={(item) => item.kind === "ready" ? item.skill.id : ""}>
                    {(item, index) => <BotSkillRow item={item()} separated={index() > 0} onToggle={setSkill} />}
                  </Each>
                </View>
              </View>
            </If>
          </If>
        </If>
      </Scroll>
      <ModalFooter
        leading={
          <Button
            size="sm"
            variant="ghost"
            label="管理技能库"
            onPress={openSkillLibrary}
            testID="bot-config-skills-manage"
          />
        }
      >
        <Button label="完成" variant="primary" onPress={props.onClose} testID="bot-skills-done" />
      </ModalFooter>
    </Modal>
  );
}
